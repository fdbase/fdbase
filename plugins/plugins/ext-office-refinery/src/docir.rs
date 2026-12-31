//! Structured `DocIr` intermediate representation and strict anti-ZIP-bomb security guards.

use std::collections::BTreeMap;
use std::fmt;
use std::io::{Cursor, Read};
use std::str::FromStr;

use quick_xml::Reader;
use quick_xml::events::Event;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use zip::ZipArchive;

/// Maximum accepted raw input archive / document byte size (`16 MiB`).
pub const MAX_ARCHIVE_BYTES: usize = 16 * 1024 * 1024;

/// Maximum total uncompressed bytes permitted across all entries in a ZIP archive (`64 MiB`).
pub const MAX_UNCOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;

/// Maximum number of entries permitted in a single ZIP archive.
pub const MAX_ENTRIES: usize = 500;

/// Maximum XML element nesting depth permitted in OOXML payloads.
pub const MAX_XML_DEPTH: usize = 128;

/// Maximum XML parser events permitted per OOXML part to prevent algorithmic DoS.
pub const MAX_XML_EVENTS: usize = 1_000_000;

/// Supported Office / document formats handled by `ext-office-refinery`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocFormat {
    Docx,
    Xlsx,
    Pptx,
    Pdf,
}

impl DocFormat {
    /// Returns the canonical lowercase format string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Docx => "docx",
            Self::Xlsx => "xlsx",
            Self::Pptx => "pptx",
            Self::Pdf => "pdf",
        }
    }
}

impl fmt::Display for DocFormat {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for DocFormat {
    type Err = OfficeError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "docx" => Ok(Self::Docx),
            "xlsx" => Ok(Self::Xlsx),
            "pptx" => Ok(Self::Pptx),
            "pdf" => Ok(Self::Pdf),
            other => Err(OfficeError::InvalidFormat(format!(
                "unsupported document format '{other}'"
            ))),
        }
    }
}

/// Structured table extracted into [`DocIr`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocIrTable {
    pub table_index: usize,
    pub page_no: u32,
    #[serde(default)]
    pub locator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

/// Normalized text chunk with page, heading hierarchy, provenance locator, and bounding box in `[0.0, 1.0]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocIrChunk {
    pub chunk_index: usize,
    pub page_no: u32,
    #[serde(default)]
    pub block_index: usize,
    #[serde(default)]
    pub locator: String,
    pub heading_path: Vec<String>,
    pub bbox: [f32; 4],
    pub text: String,
}

/// Canonical structured intermediate representation emitted by all parsers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocIr {
    pub format: DocFormat,
    pub title: String,
    pub page_count: u32,
    pub headings: Vec<String>,
    pub tables: Vec<DocIrTable>,
    pub chunks: Vec<DocIrChunk>,
    #[serde(default)]
    pub markdown_summary: String,
    pub sha256: String,
}

impl DocIr {
    /// Populates deterministic per-block/per-table provenance locators and
    /// renders the canonical `markdown_summary` for FDBase File Dual-Side Cards.
    #[must_use]
    pub fn finalize(mut self) -> Self {
        let container = locator_prefix(self.format);
        let mut page_block_counts: BTreeMap<u32, usize> = BTreeMap::new();
        for chunk in &mut self.chunks {
            let block_idx = *page_block_counts.get(&chunk.page_no).unwrap_or(&0);
            page_block_counts.insert(chunk.page_no, block_idx + 1);
            chunk.block_index = block_idx;
            chunk.locator = format!("{container}:{}#block:{block_idx}", chunk.page_no);
        }

        for table in &mut self.tables {
            table.locator = format!("{container}:{}#table:{}", table.page_no, table.table_index);
        }

        self.markdown_summary = render_markdown_summary(&self);
        self
    }
}

/// Unified error type for Office/PDF parsing, generation, and archive security guards.
#[derive(Debug, Error)]
pub enum OfficeError {
    /// Raw input exceeds `MAX_ARCHIVE_BYTES`.
    #[error("archive size {actual} bytes exceeds maximum {max} bytes")]
    ArchiveTooLarge { actual: usize, max: usize },

    /// ZIP archive contains more entries than `MAX_ENTRIES`.
    #[error("archive entry count {actual} exceeds maximum {max}")]
    TooManyEntries { actual: usize, max: usize },

    /// Declared or actual uncompressed size exceeds `MAX_UNCOMPRESSED_BYTES`.
    #[error("archive uncompressed size {actual} bytes exceeds maximum {max} bytes")]
    UncompressedTooLarge { actual: u64, max: u64 },

    /// ZIP entry path attempts directory traversal or uses an unsafe path format.
    #[error("unsafe archive entry path rejected: '{entry}'")]
    PathTraversal { entry: String },

    /// Magic header does not match the expected container or document format.
    #[error("invalid magic header: {0}")]
    InvalidMagic(String),

    /// Document structure or requested format is invalid/unsupported.
    #[error("invalid format: {0}")]
    InvalidFormat(String),

    /// ZIP container read/write error.
    #[error("zip error: {0}")]
    Zip(String),

    /// XML parsing or serialization error.
    #[error("xml error: {0}")]
    Xml(String),

    /// UTF-8 decoding error.
    #[error("utf-8 error: {0}")]
    Utf8(String),

    /// Underlying I/O error.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Convenience result alias for refinery operations.
pub type OfficeResult<T> = Result<T, OfficeError>;

/// Computes the lowercase hex-encoded SHA-256 digest of `bytes`.
#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Validates a ZIP entry path against directory traversal, absolute paths, and control chars.
pub fn validate_entry_path(name: &str) -> OfficeResult<()> {
    if name.is_empty()
        || name.starts_with('/')
        || name.contains('\\')
        || name.contains('\0')
        || has_windows_drive_prefix(name)
    {
        return Err(OfficeError::PathTraversal {
            entry: name.to_string(),
        });
    }

    for segment in name.split('/') {
        if segment == ".." {
            return Err(OfficeError::PathTraversal {
                entry: name.to_string(),
            });
        }
    }

    Ok(())
}

fn has_windows_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Security-checked in-memory view of an extracted ZIP archive.
///
/// Enforces:
/// - Compressed archive size <= `max_archive_bytes`
/// - Entry count <= `max_entries`
/// - Zero path traversal entries (`..`, leading `/`, `\`, NUL, drive letters)
/// - Both declared header size sum AND actual inflated byte stream sum <= `max_uncompressed_bytes`
#[derive(Debug, Clone)]
pub struct SafeZipArchive {
    entries: BTreeMap<String, Vec<u8>>,
}

impl SafeZipArchive {
    /// Opens and validates a ZIP archive using default production limits
    /// (`MAX_ARCHIVE_BYTES`, `MAX_UNCOMPRESSED_BYTES`, `MAX_ENTRIES`).
    pub fn from_bytes(bytes: &[u8]) -> OfficeResult<Self> {
        Self::from_bytes_with_limits(
            bytes,
            MAX_ARCHIVE_BYTES,
            MAX_UNCOMPRESSED_BYTES,
            MAX_ENTRIES,
        )
    }

    /// Opens and validates a ZIP archive using explicit limits.
    pub fn from_bytes_with_limits(
        bytes: &[u8],
        max_archive_bytes: usize,
        max_uncompressed_bytes: u64,
        max_entries: usize,
    ) -> OfficeResult<Self> {
        if bytes.len() > max_archive_bytes {
            return Err(OfficeError::ArchiveTooLarge {
                actual: bytes.len(),
                max: max_archive_bytes,
            });
        }

        if !has_zip_magic(bytes) {
            return Err(OfficeError::InvalidMagic(
                "expected ZIP container magic header (PK)".to_string(),
            ));
        }

        let mut archive = ZipArchive::new(Cursor::new(bytes))
            .map_err(|err| OfficeError::Zip(format!("failed to open zip archive: {err}")))?;

        let entry_count = archive.len();
        if entry_count > max_entries {
            return Err(OfficeError::TooManyEntries {
                actual: entry_count,
                max: max_entries,
            });
        }

        // Pass 1: validate all paths and declared uncompressed byte budget before inflating.
        let mut declared_total: u64 = 0;
        for idx in 0..entry_count {
            let entry = archive.by_index_raw(idx).map_err(|err| {
                OfficeError::Zip(format!("failed to inspect zip entry {idx}: {err}"))
            })?;
            let raw_name = entry
                .name()
                .map_err(|err| OfficeError::Zip(format!("invalid zip entry {idx} name: {err}")))?;
            validate_entry_path(&raw_name)?;
            declared_total = declared_total.saturating_add(entry.size());
            if declared_total > max_uncompressed_bytes {
                return Err(OfficeError::UncompressedTooLarge {
                    actual: declared_total,
                    max: max_uncompressed_bytes,
                });
            }
        }

        // Pass 2: inflate entries while strictly metering actual decompressed bytes.
        let mut entries = BTreeMap::new();
        let mut actual_total: u64 = 0;

        for idx in 0..entry_count {
            let entry = archive.by_index(idx).map_err(|err| {
                OfficeError::Zip(format!("failed to read zip entry {idx}: {err}"))
            })?;
            let name = entry
                .name()
                .map_err(|err| OfficeError::Zip(format!("invalid zip entry {idx} name: {err}")))?
                .into_owned();
            validate_entry_path(&name)?;

            if entry.is_dir() {
                continue;
            }

            let remaining = max_uncompressed_bytes.saturating_sub(actual_total);
            let mut limited = entry.take(remaining.saturating_add(1));
            let mut buf = Vec::new();
            limited.read_to_end(&mut buf).map_err(|err| {
                OfficeError::Zip(format!("failed to inflate zip entry '{name}': {err}"))
            })?;

            let read_len = u64::try_from(buf.len()).unwrap_or(u64::MAX);
            actual_total = actual_total.saturating_add(read_len);
            if actual_total > max_uncompressed_bytes {
                return Err(OfficeError::UncompressedTooLarge {
                    actual: actual_total,
                    max: max_uncompressed_bytes,
                });
            }

            entries.insert(name, buf);
        }

        Ok(Self { entries })
    }

    /// Returns raw bytes of an archive entry if present.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&[u8]> {
        self.entries.get(name).map(Vec::as_slice)
    }

    /// Returns UTF-8 text of an archive entry if present.
    pub fn get_utf8(&self, name: &str) -> OfficeResult<Option<String>> {
        let Some(raw) = self.get(name) else {
            return Ok(None);
        };
        let text = String::from_utf8(raw.to_vec()).map_err(|err| {
            OfficeError::Utf8(format!("entry '{name}' is not valid UTF-8: {err}"))
        })?;
        Ok(Some(text))
    }

    /// Iterates over all `(path, bytes)` entries in deterministic sorted order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &[u8])> {
        self.entries.iter().map(|(k, v)| (k.as_str(), v.as_slice()))
    }
}

/// Checks whether `bytes` begins with a valid ZIP local file header or empty-archive EOCD signature.
#[must_use]
pub fn has_zip_magic(bytes: &[u8]) -> bool {
    bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06")
}

/// Validates an XML payload against entity-expansion bombs, excessive nesting,
/// event-count DoS, and truncated/unclosed elements.
pub fn validate_xml_safety(xml: &str, part_name: &str) -> OfficeResult<()> {
    if xml.trim().is_empty() {
        return Err(OfficeError::Xml(format!(
            "{part_name} is empty or whitespace-only"
        )));
    }

    let mut reader = Reader::from_str(xml);
    reader.config_mut().check_end_names = true;
    let mut depth: usize = 0;
    let mut events: usize = 0;
    let mut saw_root = false;

    loop {
        events += 1;
        if events > MAX_XML_EVENTS {
            return Err(OfficeError::Xml(format!(
                "{part_name} exceeds maximum XML event budget ({MAX_XML_EVENTS})"
            )));
        }
        match reader.read_event() {
            Ok(Event::DocType(dt)) => {
                let raw = String::from_utf8_lossy(dt.as_ref()).to_ascii_uppercase();
                if raw.contains("<!ENTITY") || raw.contains("ENTITY") {
                    return Err(OfficeError::Xml(format!(
                        "{part_name} contains forbidden XML DOCTYPE entity declaration"
                    )));
                }
            }
            Ok(Event::Start(_)) => {
                saw_root = true;
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(OfficeError::Xml(format!(
                        "{part_name} exceeds maximum XML nesting depth ({MAX_XML_DEPTH})"
                    )));
                }
            }
            Ok(Event::Empty(_)) => {
                saw_root = true;
            }
            Ok(Event::End(_)) => {
                if depth == 0 {
                    return Err(OfficeError::Xml(format!(
                        "{part_name} has unexpected closing XML tag"
                    )));
                }
                depth -= 1;
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!(
                    "malformed XML in {part_name}: {err}"
                )));
            }
            _ => {}
        }
    }

    if !saw_root {
        return Err(OfficeError::Xml(format!(
            "{part_name} contains no XML elements"
        )));
    }
    if depth != 0 {
        return Err(OfficeError::Xml(format!(
            "{part_name} is truncated ({depth} unclosed XML element(s))"
        )));
    }

    Ok(())
}

/// Strips XML 1.0 illegal control characters while preserving tab, LF, CR, and all UTF-8/CJK text.
#[must_use]
pub fn sanitize_xml_text(raw: &str) -> String {
    raw.chars()
        .filter(|&ch| matches!(ch, '\t' | '\n' | '\r') || !ch.is_control())
        .collect()
}

const fn locator_prefix(format: DocFormat) -> &'static str {
    match format {
        DocFormat::Docx | DocFormat::Pdf => "page",
        DocFormat::Xlsx => "sheet",
        DocFormat::Pptx => "slide",
    }
}

fn escape_md_cell(raw: &str) -> String {
    raw.replace('|', "\\|")
        .replace("\r\n", " ")
        .replace(['\n', '\r'], " ")
        .trim()
        .to_string()
}

fn render_markdown_table(table: &DocIrTable) -> String {
    let col_count = table
        .headers
        .len()
        .max(table.rows.iter().map(Vec::len).max().unwrap_or(0));
    if col_count == 0 {
        return String::new();
    }

    let mut out = String::new();
    let header_cells: Vec<String> = (0..col_count)
        .map(|i| {
            table
                .headers
                .get(i)
                .map(|s| escape_md_cell(s))
                .unwrap_or_default()
        })
        .collect();
    out.push_str("| ");
    out.push_str(&header_cells.join(" | "));
    out.push_str(" |\n");

    out.push_str("| ");
    let seps: Vec<&str> = vec!["---"; col_count];
    out.push_str(&seps.join(" | "));
    out.push_str(" |\n");

    for row in &table.rows {
        let cells: Vec<String> = (0..col_count)
            .map(|i| row.get(i).map(|s| escape_md_cell(s)).unwrap_or_default())
            .collect();
        out.push_str("| ");
        out.push_str(&cells.join(" | "));
        out.push_str(" |\n");
    }
    out.trim_end().to_string()
}

fn table_plain_text(table: &DocIrTable) -> String {
    let mut lines = Vec::new();
    if !table.headers.is_empty() {
        lines.push(table.headers.join(" | "));
    }
    for row in &table.rows {
        lines.push(row.join(" | "));
    }
    lines.join("\n")
}

/// Renders a clean, deterministic Markdown summary from a [`DocIr`].
#[must_use]
pub fn render_markdown_summary(ir: &DocIr) -> String {
    let mut sections: Vec<String> = Vec::new();

    let title_trimmed = ir.title.trim();
    if !title_trimmed.is_empty() {
        sections.push(format!("# {title_trimmed}"));
    }

    if ir.format == DocFormat::Xlsx {
        if ir.tables.is_empty() {
            for (idx, heading) in ir.headings.iter().enumerate() {
                sections.push(format!(
                    "## Sheet {}: {heading}\n\n*(Empty sheet)*",
                    idx + 1
                ));
            }
        } else {
            for table in &ir.tables {
                let sheet_label = table
                    .name
                    .as_deref()
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or("Sheet");
                let md_table = render_markdown_table(table);
                if md_table.is_empty() {
                    sections.push(format!(
                        "## Sheet {}: {sheet_label}\n\n*(Empty sheet)*",
                        table.page_no
                    ));
                } else {
                    sections.push(format!(
                        "## Sheet {}: {sheet_label}\n\n{md_table}",
                        table.page_no
                    ));
                }
            }
        }
        return sections.join("\n\n");
    }

    // Group chunks and tables by 1-based page/slide number in deterministic order.
    let mut pages_set: BTreeMap<u32, (Vec<&DocIrChunk>, Vec<&DocIrTable>)> = BTreeMap::new();
    for chunk in &ir.chunks {
        pages_set.entry(chunk.page_no).or_default().0.push(chunk);
    }
    for table in &ir.tables {
        pages_set.entry(table.page_no).or_default().1.push(table);
    }

    let show_page_headers =
        ir.format == DocFormat::Pptx || ir.page_count > 1 || ir.format == DocFormat::Pdf;

    for (page_no, (page_chunks, page_tables)) in pages_set {
        let mut page_parts: Vec<String> = Vec::new();
        let table_texts: Vec<String> = page_tables.iter().map(|t| table_plain_text(t)).collect();

        if show_page_headers {
            let label = match ir.format {
                DocFormat::Pptx => "Slide",
                _ => "Page",
            };
            page_parts.push(format!("## {label} {page_no}"));
        }

        for chunk in page_chunks {
            let text = chunk.text.trim();
            if text.is_empty() {
                continue;
            }
            if table_texts.iter().any(|tt| tt == text) {
                continue;
            }
            let is_heading = chunk.heading_path.last().is_some_and(|h| h.trim() == text);
            if is_heading {
                if text == title_trimmed && chunk.chunk_index == 0 {
                    continue;
                }
                let level = if show_page_headers {
                    (chunk.heading_path.len() + 2).clamp(3, 6)
                } else {
                    (chunk.heading_path.len() + 1).clamp(2, 6)
                };
                let hashes = "#".repeat(level);
                page_parts.push(format!("{hashes} {text}"));
            } else {
                page_parts.push(text.to_string());
            }
        }

        for table in page_tables {
            let md_table = render_markdown_table(table);
            if md_table.is_empty() {
                continue;
            }
            if let Some(name) = table.name.as_deref().filter(|n| !n.trim().is_empty()) {
                page_parts.push(format!("### {name}\n\n{md_table}"));
            } else {
                page_parts.push(md_table);
            }
        }

        if !page_parts.is_empty() {
            sections.push(page_parts.join("\n\n"));
        }
    }

    sections.join("\n\n")
}

/// Extracts `<dc:title>` from OOXML `docProps/core.xml` if present and non-empty.
pub fn extract_ooxml_core_title(archive: &SafeZipArchive) -> OfficeResult<Option<String>> {
    let Some(xml) = archive.get_utf8("docProps/core.xml")? else {
        return Ok(None);
    };
    validate_xml_safety(&xml, "docProps/core.xml")?;

    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(false);
    let mut in_title = false;
    let mut title = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => {
                if e.local_name().as_ref() == b"title" {
                    in_title = true;
                }
            }
            Ok(Event::End(ref e)) => {
                if e.local_name().as_ref() == b"title" {
                    in_title = false;
                }
            }
            Ok(Event::Text(e)) if in_title => {
                let decoded = e
                    .unescape()
                    .map_err(|err| OfficeError::Xml(format!("core.xml title unescape: {err}")))?;
                title.push_str(&decoded);
            }
            Ok(Event::CData(e)) if in_title => {
                let text = std::str::from_utf8(e.as_ref())
                    .map_err(|err| OfficeError::Utf8(format!("core.xml cdata: {err}")))?;
                title.push_str(text);
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(OfficeError::Xml(format!("parse docProps/core.xml: {err}")));
            }
            _ => {}
        }
    }

    let trimmed = title.trim().to_string();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed))
    }
}

/// Computes a deterministic vertical-flow normalized BBox `[x0, y0, x1, y1]` in `[0.0, 1.0]`.
#[must_use]
pub fn normalized_flow_bbox(slot_on_page: usize, total_slots_on_page: usize) -> [f32; 4] {
    let denom = total_slots_on_page.max(1) as f32;
    let y0 = ((slot_on_page as f32) / denom).clamp(0.0, 0.99);
    let y1 = (((slot_on_page + 1) as f32) / denom).clamp(y0 + 0.01, 1.0);
    [0.05, y0, 0.95, y1]
}

/// Auto-detects the document format from magic bytes, ZIP structure, and optional filename hint.
pub fn detect_format(bytes: &[u8], filename_hint: Option<&str>) -> OfficeResult<DocFormat> {
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(OfficeError::ArchiveTooLarge {
            actual: bytes.len(),
            max: MAX_ARCHIVE_BYTES,
        });
    }

    if bytes.starts_with(b"%PDF-") {
        return Ok(DocFormat::Pdf);
    }

    if has_zip_magic(bytes) {
        let archive = SafeZipArchive::from_bytes(bytes)?;
        if archive.get("word/document.xml").is_some() {
            return Ok(DocFormat::Docx);
        }
        if archive.get("xl/workbook.xml").is_some() {
            return Ok(DocFormat::Xlsx);
        }
        if archive.get("ppt/presentation.xml").is_some()
            || archive
                .iter()
                .any(|(name, _)| name.starts_with("ppt/slides/slide") && name.ends_with(".xml"))
        {
            return Ok(DocFormat::Pptx);
        }
        return Err(OfficeError::InvalidFormat(
            "ZIP archive does not match DOCX, XLSX, or PPTX OOXML layout".to_string(),
        ));
    }

    if let Some(hint) = filename_hint
        && let Some(ext) = hint.rsplit('.').next()
    {
        return Err(OfficeError::InvalidMagic(format!(
            "file bytes do not match magic header for extension '.{ext}'"
        )));
    }

    Err(OfficeError::InvalidMagic(
        "unrecognized document magic bytes (expected %PDF- or OOXML ZIP)".to_string(),
    ))
}

/// Parses raw document bytes into [`DocIr`] using an explicit format or auto-detection.
pub fn parse_document(
    bytes: &[u8],
    format_hint: Option<&str>,
    filename_hint: Option<&str>,
) -> OfficeResult<DocIr> {
    let format = match format_hint.map(str::trim) {
        None | Some("") | Some("auto") | Some("AUTO") => detect_format(bytes, filename_hint)?,
        Some(raw) => DocFormat::from_str(raw)?,
    };

    match format {
        DocFormat::Docx => crate::docx::parse_docx(bytes),
        DocFormat::Xlsx => crate::xlsx::parse_xlsx(bytes),
        DocFormat::Pptx => crate::pptx::parse_pptx(bytes),
        DocFormat::Pdf => crate::pdf::parse_pdf(bytes),
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use zip::CompressionMethod;
    use zip::write::SimpleFileOptions;

    use super::*;

    fn build_zip(entries: &[(&str, &[u8])]) -> OfficeResult<Vec<u8>> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, data) in entries {
                writer
                    .start_file(*name, options)
                    .map_err(|err| OfficeError::Zip(err.to_string()))?;
                writer.write_all(data)?;
            }
            writer
                .finish()
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
        }
        Ok(cursor.into_inner())
    }

    #[test]
    fn rejects_path_traversal_variants() {
        for bad in [
            "",
            "../etc/passwd",
            "word/../../evil.xml",
            "/etc/passwd",
            "word\\document.xml",
            "C:secret.txt",
            "word/doc\0.xml",
        ] {
            assert!(
                matches!(
                    validate_entry_path(bad),
                    Err(OfficeError::PathTraversal { .. })
                ),
                "expected path '{bad}' to be rejected"
            );
        }
        assert!(validate_entry_path("word/document.xml").is_ok());
        assert!(validate_entry_path("[Content_Types].xml").is_ok());
    }

    #[test]
    fn rejects_zip_with_too_many_entries() -> OfficeResult<()> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            for i in 0..=MAX_ENTRIES {
                writer
                    .start_file(format!("entries/f{i}.txt"), options)
                    .map_err(|err| OfficeError::Zip(err.to_string()))?;
                writer.write_all(b"x")?;
            }
            writer
                .finish()
                .map_err(|err| OfficeError::Zip(err.to_string()))?;
        }
        let bytes = cursor.into_inner();
        let res = SafeZipArchive::from_bytes(&bytes);
        assert!(matches!(
            res,
            Err(OfficeError::TooManyEntries { actual, max }) if actual == MAX_ENTRIES + 1 && max == MAX_ENTRIES
        ));
        Ok(())
    }

    #[test]
    fn rejects_real_high_compression_zip_bomb_exceeding_64_mib() -> OfficeResult<()> {
        // 65 MiB of zeros deflates to ~65 KiB, well under MAX_ARCHIVE_BYTES (16 MiB)
        // but exceeding MAX_UNCOMPRESSED_BYTES (64 MiB).
        let payload = vec![0u8; (65 * 1024 * 1024) as usize];
        let zip_bytes = build_zip(&[("word/document.xml", &payload)])?;
        assert!(zip_bytes.len() < MAX_ARCHIVE_BYTES);

        let res = SafeZipArchive::from_bytes(&zip_bytes);
        assert!(matches!(res, Err(OfficeError::UncompressedTooLarge { .. })));
        Ok(())
    }

    #[test]
    fn rejects_oversized_archive_bytes() {
        let fake = vec![b'P'; 1024];
        let res = SafeZipArchive::from_bytes_with_limits(&fake, 512, MAX_UNCOMPRESSED_BYTES, 10);
        assert!(matches!(
            res,
            Err(OfficeError::ArchiveTooLarge {
                actual: 1024,
                max: 512
            })
        ));
    }

    #[test]
    fn rejects_zip_containing_traversal_entry() -> OfficeResult<()> {
        let bytes = build_zip(&[("../escape.xml", b"<x/>")])?;
        let res = SafeZipArchive::from_bytes(&bytes);
        assert!(matches!(res, Err(OfficeError::PathTraversal { .. })));
        Ok(())
    }

    #[test]
    fn rejects_spoofed_magic_bytes() {
        let fake_png = b"\x89PNG\r\n\x1a\nnot-an-office-doc";
        assert!(matches!(
            detect_format(fake_png, Some("report.docx")),
            Err(OfficeError::InvalidMagic(_))
        ));
        assert!(matches!(
            parse_document(fake_png, Some("docx"), None),
            Err(OfficeError::InvalidMagic(_))
        ));
    }

    #[test]
    fn rejects_xml_entity_bomb_deep_nesting_and_truncated_xml() {
        let xxe = r#"<?xml version="1.0"?>
<!DOCTYPE lolz [ <!ENTITY lol "lol"> ]>
<root>&lol;</root>"#;
        assert!(matches!(
            validate_xml_safety(xxe, "word/document.xml"),
            Err(OfficeError::Xml(_))
        ));

        let truncated = r#"<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Hello"#;
        assert!(matches!(
            validate_xml_safety(truncated, "word/document.xml"),
            Err(OfficeError::Xml(_))
        ));

        let mut deep = String::new();
        for _ in 0..=MAX_XML_DEPTH {
            deep.push_str("<a>");
        }
        for _ in 0..=MAX_XML_DEPTH {
            deep.push_str("</a>");
        }
        assert!(matches!(
            validate_xml_safety(&deep, "word/document.xml"),
            Err(OfficeError::Xml(_))
        ));
    }

    #[test]
    fn rejects_truncated_zip_archive_without_panicking() -> OfficeResult<()> {
        let valid = build_zip(&[("word/document.xml", b"<w:document/>")])?;
        let truncated = &valid[..valid.len() / 2];
        let res = SafeZipArchive::from_bytes(truncated);
        assert!(matches!(res, Err(OfficeError::Zip(_))));
        Ok(())
    }
}
