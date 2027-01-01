//! High-throughput concurrent Tokio batch extractor for bilingual EN/ZH
//! contracts, invoices, PI/B/L, and quotations with exact source provenance.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::schema::{
    MatrixFieldSpec, MatrixFieldType, MatrixTableSchema, SchemaValidationError, normalize_term,
};

/// Default bounded concurrency for batch document extraction.
pub const DEFAULT_MAX_CONCURRENCY: usize = 8;

/// Hard upper bound on concurrent Tokio extraction tasks per batch.
pub const MAX_CONCURRENCY_LIMIT: usize = 32;

/// Default maximum characters included in `raw_snippet`.
pub const DEFAULT_MAX_SNIPPET_CHARS: usize = 160;

/// Maximum number of documents accepted in a single batch extraction call.
pub const MAX_DOCUMENTS_PER_BATCH: usize = 500;

/// Maximum byte size of a single document's text content (`4 MiB`).
pub const MAX_DOCUMENT_BYTES: usize = 4 * 1024 * 1024;

/// Maximum aggregate text bytes across all documents in a batch (`16 MiB`).
pub const MAX_BATCH_BYTES: usize = 16 * 1024 * 1024;

const fn default_max_concurrency() -> usize {
    DEFAULT_MAX_CONCURRENCY
}

const fn default_max_snippet_chars() -> usize {
    DEFAULT_MAX_SNIPPET_CHARS
}

/// Errors produced by batch extraction input validation or execution.
#[derive(Debug, Error)]
pub enum ExtractorError {
    #[error(transparent)]
    InvalidSchema(#[from] SchemaValidationError),

    #[error("invalid batch input: {0}")]
    InvalidInput(String),

    #[error("batch execution error: {0}")]
    Execution(String),

    #[error("batch extraction cancelled")]
    Cancelled,
}

/// A single 1-based page of source text within a [`DocumentInput`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageInput {
    #[serde(default)]
    pub page_no: usize,
    pub text: String,
}

/// Source document input for structured matrix extraction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentInput {
    pub doc_id: String,
    pub source_uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default)]
    pub pages: Vec<PageInput>,
}

impl DocumentInput {
    /// Returns normalized 1-based `(page_no, text)` entries.
    #[must_use]
    pub fn normalized_pages(&self) -> Vec<(usize, String)> {
        if !self.pages.is_empty() {
            return self
                .pages
                .iter()
                .enumerate()
                .map(|(idx, page)| {
                    let page_no = if page.page_no > 0 {
                        page.page_no
                    } else {
                        idx + 1
                    };
                    (page_no, page.text.clone())
                })
                .collect();
        }
        if let Some(content) = &self.content
            && !content.is_empty()
        {
            return content
                .split('\u{000c}')
                .enumerate()
                .map(|(idx, part)| (idx + 1, part.to_string()))
                .collect();
        }
        Vec::new()
    }

    fn total_bytes(&self) -> usize {
        if !self.pages.is_empty() {
            self.pages.iter().map(|p| p.text.len()).sum()
        } else {
            self.content.as_ref().map_or(0, String::len)
        }
    }
}

/// Runtime options controlling bounded concurrency and snippet formatting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchExtractOptions {
    #[serde(default = "default_max_concurrency")]
    pub max_concurrency: usize,
    #[serde(default = "default_max_snippet_chars")]
    pub max_snippet_chars: usize,
}

impl Default for BatchExtractOptions {
    fn default() -> Self {
        Self {
            max_concurrency: DEFAULT_MAX_CONCURRENCY,
            max_snippet_chars: DEFAULT_MAX_SNIPPET_CHARS,
        }
    }
}

/// Input payload for concurrent batch matrix extraction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchExtractRequest {
    pub schema: MatrixTableSchema,
    pub documents: Vec<DocumentInput>,
    #[serde(default)]
    pub options: BatchExtractOptions,
}

/// Exact source provenance attached to every extracted cell.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SourceProvenance {
    pub source_uri: String,
    /// 1-based page number inside the source document.
    pub page_no: usize,
    /// 1-based line number within the page text.
    pub line_no: usize,
    /// 0-based Unicode scalar (`char`) offset from the start of the page text
    /// pointing to the start of the extracted value span.
    pub char_offset: usize,
    /// Verbatim source excerpt containing the matched label and value.
    pub raw_snippet: String,
    /// Canonical alias of `raw_snippet` for FDBase File Dual-Side Card provenance.
    #[serde(default)]
    pub snippet: String,
    /// Confidence score in `[0.0, 1.0]`.
    pub confidence: f64,
}

/// Strategy that produced an extracted cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchKind {
    KeyValue,
    MarkdownTable,
    LabelLine,
}

/// Strongly typed normalized value stored inside an [`ExtractedCell`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExtractedValue {
    Text {
        value: String,
    },
    Number {
        value: f64,
        raw: String,
    },
    Currency {
        amount: f64,
        minor_units: i64,
        currency: String,
        raw: String,
    },
    Date {
        iso_date: String,
        raw: String,
    },
    Boolean {
        value: bool,
        raw: String,
    },
}

/// Single extracted matrix cell with typed value, deterministic confidence, and exact provenance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtractedCell {
    pub field_key: String,
    pub field_label: String,
    pub field_type: MatrixFieldType,
    pub value: ExtractedValue,
    #[serde(default)]
    pub confidence: f64,
    pub matched_by: String,
    pub match_kind: MatchKind,
    pub provenance: SourceProvenance,
}

/// Diagnostic entry describing a required schema field missing from a document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MissingFieldDiagnostic {
    pub field_key: String,
    pub field_label: String,
    pub field_type: MatrixFieldType,
    pub reason: String,
}

/// Extraction output for a single source document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtractedRow {
    pub doc_id: String,
    pub source_uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Extracted cells keyed by `field_key` in deterministic alphabetical order.
    pub cells: BTreeMap<String, ExtractedCell>,
    /// Diagnostics for required schema fields that were missing or failed typed parsing.
    pub missing_required_fields: Vec<MissingFieldDiagnostic>,
    /// `true` when all required schema fields were extracted cleanly.
    pub complete: bool,
}

/// Aggregate batch extraction counters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchExtractStats {
    pub total_documents: usize,
    pub complete_documents: usize,
    pub incomplete_documents: usize,
    pub total_cells_extracted: usize,
    pub total_missing_required: usize,
    pub max_concurrency_used: usize,
}

/// Deterministic batch extraction response preserving input document ordering.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BatchExtractResult {
    pub table_name: String,
    pub rows: Vec<ExtractedRow>,
    pub stats: BatchExtractStats,
}

/// Runs concurrent bounded-semaphore extraction on Tokio's blocking thread pool and returns deterministic rows.
#[cfg(test)]
pub async fn extract_batch(
    request: BatchExtractRequest,
) -> Result<BatchExtractResult, ExtractorError> {
    extract_batch_cancellable(request, CancellationToken::new()).await
}

/// Runs concurrent bounded-semaphore extraction on `tokio::task::spawn_blocking` while honoring
/// `rpc.cancel` via [`CancellationToken`] so Tokio async worker threads and heartbeats are never starved.
pub async fn extract_batch_cancellable(
    request: BatchExtractRequest,
    cancel: CancellationToken,
) -> Result<BatchExtractResult, ExtractorError> {
    if cancel.is_cancelled() {
        return Err(ExtractorError::Cancelled);
    }
    request.schema.validate()?;

    if request.documents.len() > MAX_DOCUMENTS_PER_BATCH {
        return Err(ExtractorError::InvalidInput(format!(
            "batch contains {} documents, exceeding maximum {MAX_DOCUMENTS_PER_BATCH}",
            request.documents.len()
        )));
    }

    let mut seen_doc_ids = HashSet::with_capacity(request.documents.len());
    let mut total_batch_bytes: usize = 0;

    for (idx, doc) in request.documents.iter().enumerate() {
        if doc.doc_id.trim().is_empty() {
            return Err(ExtractorError::InvalidInput(format!(
                "documents[{idx}].doc_id must not be empty"
            )));
        }
        if doc.source_uri.trim().is_empty() {
            return Err(ExtractorError::InvalidInput(format!(
                "documents[{idx}].source_uri must not be empty"
            )));
        }
        if !seen_doc_ids.insert(doc.doc_id.as_str()) {
            return Err(ExtractorError::InvalidInput(format!(
                "duplicate doc_id '{}' in batch",
                doc.doc_id
            )));
        }
        let doc_bytes = doc.total_bytes();
        if doc_bytes > MAX_DOCUMENT_BYTES {
            return Err(ExtractorError::InvalidInput(format!(
                "document '{}' exceeds max size of {MAX_DOCUMENT_BYTES} bytes",
                doc.doc_id
            )));
        }
        total_batch_bytes = total_batch_bytes.saturating_add(doc_bytes);
        if total_batch_bytes > MAX_BATCH_BYTES {
            return Err(ExtractorError::InvalidInput(format!(
                "batch total text exceeds max size of {MAX_BATCH_BYTES} bytes"
            )));
        }
    }

    let max_concurrency = request
        .options
        .max_concurrency
        .clamp(1, MAX_CONCURRENCY_LIMIT);
    let max_snippet_chars = request.options.max_snippet_chars.clamp(32, 1000);
    let total_documents = request.documents.len();
    let table_name = request.schema.table_name.clone();

    if total_documents == 0 {
        return Ok(BatchExtractResult {
            table_name,
            rows: Vec::new(),
            stats: BatchExtractStats {
                total_documents: 0,
                complete_documents: 0,
                incomplete_documents: 0,
                total_cells_extracted: 0,
                total_missing_required: 0,
                max_concurrency_used: max_concurrency,
            },
        });
    }

    let compiled = Arc::new(CompiledSchema::from_schema(request.schema));
    let semaphore = Arc::new(Semaphore::new(max_concurrency));
    let mut join_set: JoinSet<Result<(usize, ExtractedRow), ExtractorError>> = JoinSet::new();

    for (index, doc) in request.documents.into_iter().enumerate() {
        let sem = Arc::clone(&semaphore);
        let schema_ref = Arc::clone(&compiled);
        let task_cancel = cancel.clone();
        join_set.spawn(async move {
            let _permit = tokio::select! {
                () = task_cancel.cancelled() => return Err(ExtractorError::Cancelled),
                acquired = sem.acquire_owned() => acquired
                    .map_err(|err| ExtractorError::Execution(format!("semaphore closed: {err}")))?,
            };
            if task_cancel.is_cancelled() {
                return Err(ExtractorError::Cancelled);
            }
            let blocking_cancel = task_cancel.clone();
            let row = tokio::task::spawn_blocking(move || {
                if blocking_cancel.is_cancelled() {
                    return Err(ExtractorError::Cancelled);
                }
                Ok(extract_single_document(
                    &schema_ref,
                    &doc,
                    max_snippet_chars,
                ))
            })
            .await
            .map_err(|err| {
                ExtractorError::Execution(format!("blocking extraction failed: {err}"))
            })??;
            Ok((index, row))
        });
    }

    let mut ordered_slots: Vec<Option<ExtractedRow>> = vec![None; total_documents];
    loop {
        tokio::select! {
            () = cancel.cancelled() => {
                join_set.abort_all();
                return Err(ExtractorError::Cancelled);
            }
            next = join_set.join_next() => {
                let Some(joined) = next else {
                    break;
                };
                let (idx, row) = joined
                    .map_err(|err| ExtractorError::Execution(format!("extraction task failed: {err}")))??;
                if let Some(slot) = ordered_slots.get_mut(idx) {
                    *slot = Some(row);
                }
            }
        }
    }

    let mut rows = Vec::with_capacity(total_documents);
    for (idx, slot) in ordered_slots.into_iter().enumerate() {
        let row = slot.ok_or_else(|| {
            ExtractorError::Execution(format!(
                "missing extraction result for document index {idx}"
            ))
        })?;
        rows.push(row);
    }

    let complete_documents = rows.iter().filter(|r| r.complete).count();
    let incomplete_documents = total_documents.saturating_sub(complete_documents);
    let total_cells_extracted: usize = rows.iter().map(|r| r.cells.len()).sum();
    let total_missing_required: usize = rows.iter().map(|r| r.missing_required_fields.len()).sum();

    Ok(BatchExtractResult {
        table_name,
        rows,
        stats: BatchExtractStats {
            total_documents,
            complete_documents,
            incomplete_documents,
            total_cells_extracted,
            total_missing_required,
            max_concurrency_used: max_concurrency,
        },
    })
}

#[derive(Debug, Clone)]
struct MatchTerm {
    display: String,
    normalized: String,
    is_primary_label: bool,
}

#[derive(Debug, Clone)]
struct CompiledField {
    spec: MatrixFieldSpec,
    terms: Vec<MatchTerm>,
}

#[derive(Debug, Clone)]
struct CompiledSchema {
    fields: Vec<CompiledField>,
}

impl CompiledSchema {
    fn from_schema(schema: MatrixTableSchema) -> Self {
        let fields = schema
            .fields
            .into_iter()
            .map(|spec| {
                let mut terms = Vec::with_capacity(1 + spec.aliases.len());
                terms.push(MatchTerm {
                    normalized: normalize_term(&spec.label),
                    display: spec.label.clone(),
                    is_primary_label: true,
                });
                for alias in &spec.aliases {
                    terms.push(MatchTerm {
                        normalized: normalize_term(alias),
                        display: alias.clone(),
                        is_primary_label: false,
                    });
                }
                // Match longest terms first so specific labels outrank shorter substrings.
                terms.sort_by(|a, b| {
                    b.normalized
                        .chars()
                        .count()
                        .cmp(&a.normalized.chars().count())
                        .then_with(|| b.is_primary_label.cmp(&a.is_primary_label))
                        .then_with(|| a.display.cmp(&b.display))
                });
                CompiledField { spec, terms }
            })
            .collect();
        Self { fields }
    }
}

#[derive(Debug, Clone, Copy)]
struct LineSpan<'a> {
    line_no: usize,
    char_start: usize,
    text: &'a str,
}

#[derive(Debug, Clone)]
struct DocumentHints {
    currency: Option<String>,
    magnitude_multiplier: f64,
}

#[derive(Debug, Clone)]
struct Candidate {
    cell: ExtractedCell,
    score_rank: u32,
}

#[derive(Debug, Clone)]
struct ParseFailureNote {
    page_no: usize,
    line_no: usize,
    raw_value: String,
}

#[derive(Debug, Clone)]
struct ParsedValueSpan {
    value: ExtractedValue,
    /// Relative char offset within the candidate value string where the matched token begins.
    rel_char_offset: usize,
    /// Confidence adjustment in `[-0.10, +0.04]`.
    confidence_delta: f64,
}

fn extract_single_document(
    schema: &CompiledSchema,
    doc: &DocumentInput,
    max_snippet_chars: usize,
) -> ExtractedRow {
    let pages = doc.normalized_pages();
    let hints = detect_document_hints(&pages);

    let mut best_candidates: BTreeMap<String, Candidate> = BTreeMap::new();
    let mut parse_failures: BTreeMap<String, ParseFailureNote> = BTreeMap::new();

    for (page_no, page_text) in &pages {
        let lines = split_lines_with_offsets(page_text);

        // Pass 1: Markdown tables (both 2-col KV tables and header+data tables).
        extract_from_markdown_tables(
            schema,
            &doc.source_uri,
            *page_no,
            &lines,
            &hints,
            max_snippet_chars,
            &mut best_candidates,
            &mut parse_failures,
        );

        // Pass 2: Key:Value lines (including multi-segment lines) and Label-Line + Next-Line values.
        extract_from_lines(
            schema,
            &doc.source_uri,
            *page_no,
            &lines,
            &hints,
            max_snippet_chars,
            &mut best_candidates,
            &mut parse_failures,
        );
    }

    let cells: BTreeMap<String, ExtractedCell> = best_candidates
        .into_iter()
        .map(|(k, candidate)| (k, candidate.cell))
        .collect();

    let mut missing_required_fields = Vec::new();
    for field in &schema.fields {
        if field.spec.required && !cells.contains_key(&field.spec.key) {
            let reason = if let Some(failure) = parse_failures.get(&field.spec.key) {
                format!(
                    "label matched at page {} line {}, but value '{}' could not be parsed as {}",
                    failure.page_no, failure.line_no, failure.raw_value, field.spec.field_type
                )
            } else {
                format!(
                    "no matching label or alias found for required {} field '{}'",
                    field.spec.field_type, field.spec.label
                )
            };
            missing_required_fields.push(MissingFieldDiagnostic {
                field_key: field.spec.key.clone(),
                field_label: field.spec.label.clone(),
                field_type: field.spec.field_type,
                reason,
            });
        }
    }

    let complete = missing_required_fields.is_empty();

    ExtractedRow {
        doc_id: doc.doc_id.clone(),
        source_uri: doc.source_uri.clone(),
        title: doc.title.clone(),
        cells,
        missing_required_fields,
        complete,
    }
}

fn split_lines_with_offsets(text: &str) -> Vec<LineSpan<'_>> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut line_no = 1usize;
    let mut line_byte_start = 0usize;
    let mut line_char_start = 0usize;

    for (char_pos, (byte_idx, ch)) in text.char_indices().enumerate() {
        if ch == '\n' {
            let raw_slice = &text[line_byte_start..byte_idx];
            let trimmed_cr = raw_slice.strip_suffix('\r').unwrap_or(raw_slice);
            lines.push(LineSpan {
                line_no,
                char_start: line_char_start,
                text: trimmed_cr,
            });
            line_no += 1;
            line_byte_start = byte_idx + 1;
            line_char_start = char_pos + 1;
        }
    }

    if line_byte_start < text.len() {
        let raw_slice = &text[line_byte_start..];
        let trimmed_cr = raw_slice.strip_suffix('\r').unwrap_or(raw_slice);
        lines.push(LineSpan {
            line_no,
            char_start: line_char_start,
            text: trimmed_cr,
        });
    }

    lines
}

fn detect_document_hints(pages: &[(usize, String)]) -> DocumentHints {
    let mut currency: Option<String> = None;
    let mut magnitude_multiplier: f64 = 1.0;

    for (_, page_text) in pages {
        for line in page_text.lines() {
            if let Some((lhs, rhs)) = split_key_value_once(line) {
                let key_norm = normalize_term(strip_markdown_prefix(lhs));
                if currency.is_none()
                    && (key_norm == "currency"
                        || key_norm == "ccy"
                        || key_norm == "币种"
                        || key_norm == "结算币种"
                        || key_norm == "货币"
                        || key_norm.contains("currency"))
                    && let Some(code) = detect_currency_code(rhs)
                {
                    currency = Some(code.to_string());
                }
                if (magnitude_multiplier - 1.0).abs() < f64::EPSILON
                    && (key_norm == "unit"
                        || key_norm == "单位"
                        || key_norm == "金额单位"
                        || key_norm == "amount unit")
                {
                    let rhs_trimmed = rhs.trim();
                    if rhs_trimmed.contains("亿元") {
                        magnitude_multiplier = 100_000_000.0;
                    } else if rhs_trimmed.contains("万元") {
                        magnitude_multiplier = 10_000.0;
                    } else if rhs_trimmed.contains("千元") {
                        magnitude_multiplier = 1_000.0;
                    }
                    if currency.is_none()
                        && let Some(code) = detect_currency_code(rhs_trimmed)
                    {
                        currency = Some(code.to_string());
                    }
                }
            }
        }
    }

    DocumentHints {
        currency,
        magnitude_multiplier,
    }
}

#[allow(clippy::too_many_arguments)]
fn extract_from_markdown_tables(
    schema: &CompiledSchema,
    source_uri: &str,
    page_no: usize,
    lines: &[LineSpan<'_>],
    hints: &DocumentHints,
    max_snippet_chars: usize,
    best_candidates: &mut BTreeMap<String, Candidate>,
    parse_failures: &mut BTreeMap<String, ParseFailureNote>,
) {
    let mut i = 0usize;
    while i < lines.len() {
        let Some(first_cells) = parse_markdown_table_row(lines[i]) else {
            i += 1;
            continue;
        };

        // Check for header + separator + data rows (horizontal schema table).
        if i + 2 < lines.len() && is_markdown_separator_row(lines[i + 1].text) {
            let header_matches: Vec<Option<(&CompiledField, &MatchTerm)>> = first_cells
                .iter()
                .map(|cell| match_exact_term(schema, cell.text))
                .collect();
            let has_header_field_match = header_matches.iter().any(Option::is_some);

            let mut row_idx = i + 2;
            while row_idx < lines.len() {
                let Some(data_cells) = parse_markdown_table_row(lines[row_idx]) else {
                    break;
                };

                // Case 1: Horizontal column-header table.
                if has_header_field_match {
                    for (col_idx, matched) in header_matches.iter().enumerate() {
                        if let (Some((field, term)), Some(val_cell)) =
                            (matched, data_cells.get(col_idx))
                        {
                            record_candidate(
                                field,
                                term,
                                MatchKind::MarkdownTable,
                                0.93,
                                source_uri,
                                page_no,
                                lines[row_idx],
                                val_cell.text,
                                val_cell.char_offset,
                                hints,
                                max_snippet_chars,
                                best_candidates,
                                parse_failures,
                            );
                        }
                    }
                }

                // Case 2: 2-column Key | Value table (even when header is generic like "| Field | Value |").
                if data_cells.len() >= 2
                    && let Some((field, term)) = match_exact_term(schema, data_cells[0].text)
                {
                    record_candidate(
                        field,
                        term,
                        MatchKind::MarkdownTable,
                        0.94,
                        source_uri,
                        page_no,
                        lines[row_idx],
                        data_cells[1].text,
                        data_cells[1].char_offset,
                        hints,
                        max_snippet_chars,
                        best_candidates,
                        parse_failures,
                    );
                }

                row_idx += 1;
            }
            i = row_idx;
            continue;
        }

        // Single/headerless 2-column markdown row (`| Key | Value |`).
        if first_cells.len() >= 2
            && !is_markdown_separator_row(lines[i].text)
            && let Some((field, term)) = match_exact_term(schema, first_cells[0].text)
        {
            record_candidate(
                field,
                term,
                MatchKind::MarkdownTable,
                0.92,
                source_uri,
                page_no,
                lines[i],
                first_cells[1].text,
                first_cells[1].char_offset,
                hints,
                max_snippet_chars,
                best_candidates,
                parse_failures,
            );
        }

        i += 1;
    }
}

#[derive(Debug, Clone, Copy)]
struct TableCellSpan<'a> {
    text: &'a str,
    char_offset: usize,
}

fn parse_markdown_table_row(line: LineSpan<'_>) -> Option<Vec<TableCellSpan<'_>>> {
    let trimmed = line.text.trim();
    if !trimmed.starts_with('|') || !trimmed.ends_with('|') || trimmed.len() < 3 {
        return None;
    }

    let mut cells = Vec::new();
    let mut pipe_positions = Vec::new();
    for (byte_idx, ch) in line.text.char_indices() {
        if ch == '|' {
            pipe_positions.push(byte_idx);
        }
    }
    if pipe_positions.len() < 3 {
        return None;
    }

    for pair in pipe_positions.windows(2) {
        let start_byte = pair[0] + 1;
        let end_byte = pair[1];
        if start_byte > end_byte {
            continue;
        }
        let raw_cell = &line.text[start_byte..end_byte];
        let trimmed_start = raw_cell.trim_start();
        let leading_bytes = raw_cell.len() - trimmed_start.len();
        let cleaned = trimmed_start.trim_end();
        let value_byte_start = start_byte + leading_bytes;
        let value_char_offset = line.char_start + byte_to_char_offset(line.text, value_byte_start);
        cells.push(TableCellSpan {
            text: cleaned,
            char_offset: value_char_offset,
        });
    }

    if cells.is_empty() { None } else { Some(cells) }
}

fn is_markdown_separator_row(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with('|') || !trimmed.ends_with('|') {
        return false;
    }
    let mut has_dash = false;
    for ch in trimmed.chars() {
        match ch {
            '|' | ':' | ' ' | '\t' => {}
            '-' => has_dash = true,
            _ => return false,
        }
    }
    has_dash
}

#[allow(clippy::too_many_arguments)]
fn extract_from_lines(
    schema: &CompiledSchema,
    source_uri: &str,
    page_no: usize,
    lines: &[LineSpan<'_>],
    hints: &DocumentHints,
    max_snippet_chars: usize,
    best_candidates: &mut BTreeMap<String, Candidate>,
    parse_failures: &mut BTreeMap<String, ParseFailureNote>,
) {
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.text.trim();
        if trimmed.is_empty()
            || is_markdown_separator_row(trimmed)
            || (trimmed.starts_with('|') && trimmed.ends_with('|'))
        {
            continue;
        }

        // Support multiple key:value segments on one line (delimited by ` | `, `；`, or `; `).
        let segments = split_line_segments(*line);
        let mut matched_kv_on_line = false;

        for seg in &segments {
            if let Some((key_raw, val_raw, val_char_offset)) = split_key_value_with_offset(*seg)
                && let Some((field, term)) = match_key_label(schema, key_raw)
            {
                matched_kv_on_line = true;
                if !val_raw.is_empty() {
                    let base_conf = if term.is_primary_label { 0.96 } else { 0.93 };
                    record_candidate(
                        field,
                        term,
                        MatchKind::KeyValue,
                        base_conf,
                        source_uri,
                        page_no,
                        *line,
                        val_raw,
                        val_char_offset,
                        hints,
                        max_snippet_chars,
                        best_candidates,
                        parse_failures,
                    );
                } else if let Some(next_line) = next_non_empty_line(lines, idx + 1) {
                    // Label ended with `:` and value sits on the following line.
                    let (val_trimmed, val_offset) = trim_with_char_offset(next_line);
                    record_candidate(
                        field,
                        term,
                        MatchKind::LabelLine,
                        0.88,
                        source_uri,
                        page_no,
                        next_line,
                        val_trimmed,
                        val_offset,
                        hints,
                        max_snippet_chars,
                        best_candidates,
                        parse_failures,
                    );
                }
            }
        }

        if matched_kv_on_line {
            continue;
        }

        // Strategy C1: Standalone label/alias line whose value is on the very next non-empty line.
        if let Some((field, term)) = match_exact_term(schema, strip_markdown_prefix(trimmed)) {
            if let Some(next_line) = next_non_empty_line(lines, idx + 1) {
                let next_trimmed = next_line.text.trim();
                // Avoid consuming another schema label line as a value.
                if match_exact_term(schema, strip_markdown_prefix(next_trimmed)).is_none()
                    && split_key_value_once(next_trimmed).is_none()
                {
                    let (val_trimmed, val_offset) = trim_with_char_offset(next_line);
                    record_candidate(
                        field,
                        term,
                        MatchKind::LabelLine,
                        0.85,
                        source_uri,
                        page_no,
                        next_line,
                        val_trimmed,
                        val_offset,
                        hints,
                        max_snippet_chars,
                        best_candidates,
                        parse_failures,
                    );
                }
            }
            continue;
        }

        // Strategy C2: Label prefix followed by whitespace and value on the same line (no colon).
        if let Some((field, term, val_slice, val_char_offset)) =
            match_label_prefix_with_inline_value(schema, *line)
        {
            record_candidate(
                field,
                term,
                MatchKind::LabelLine,
                0.86,
                source_uri,
                page_no,
                *line,
                val_slice,
                val_char_offset,
                hints,
                max_snippet_chars,
                best_candidates,
                parse_failures,
            );
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct SegmentSpan<'a> {
    text: &'a str,
    char_start: usize,
}

fn split_line_segments(line: LineSpan<'_>) -> Vec<SegmentSpan<'_>> {
    // Only split on `|` or `；` or `; ` when the line actually looks like multi-KV metadata.
    let text = line.text;
    let mut split_points = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let rest = &text[i..];
        if rest.starts_with(" | ") {
            split_points.push((i, 3usize));
            i += 3;
            continue;
        }
        if rest.starts_with('；') {
            split_points.push((i, '；'.len_utf8()));
            i += '；'.len_utf8();
            continue;
        }
        if rest.starts_with("; ") {
            split_points.push((i, 2usize));
            i += 2;
            continue;
        }
        if let Some(ch) = rest.chars().next() {
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    if split_points.is_empty() {
        return vec![SegmentSpan {
            text,
            char_start: line.char_start,
        }];
    }

    let mut segments = Vec::with_capacity(split_points.len() + 1);
    let mut start = 0usize;
    for (pos, sep_len) in split_points {
        let slice = &text[start..pos];
        if !slice.trim().is_empty() {
            segments.push(SegmentSpan {
                text: slice,
                char_start: line.char_start + byte_to_char_offset(text, start),
            });
        }
        start = pos + sep_len;
    }
    if start < text.len() {
        let slice = &text[start..];
        if !slice.trim().is_empty() {
            segments.push(SegmentSpan {
                text: slice,
                char_start: line.char_start + byte_to_char_offset(text, start),
            });
        }
    }
    segments
}

fn split_key_value_once(text: &str) -> Option<(&str, &str)> {
    let sep_pos = find_kv_separator(text)?;
    let ch = text[sep_pos..].chars().next()?;
    let lhs = text[..sep_pos].trim();
    let rhs = text[sep_pos + ch.len_utf8()..].trim();
    if lhs.is_empty() {
        None
    } else {
        Some((lhs, rhs))
    }
}

fn split_key_value_with_offset(seg: SegmentSpan<'_>) -> Option<(&str, &str, usize)> {
    let sep_pos = find_kv_separator(seg.text)?;
    let sep_ch = seg.text[sep_pos..].chars().next()?;
    let lhs = seg.text[..sep_pos].trim();
    if lhs.is_empty() {
        return None;
    }
    let after_sep_byte = sep_pos + sep_ch.len_utf8();
    let rhs_raw = &seg.text[after_sep_byte..];
    let rhs_trim_start = rhs_raw.trim_start();
    let leading_ws_bytes = rhs_raw.len() - rhs_trim_start.len();
    let val_cleaned = strip_wrapping_emphasis_slice(rhs_trim_start.trim_end());
    let emphasis_lead_bytes = rhs_trim_start.find(val_cleaned).unwrap_or(0);
    let val_byte_pos = after_sep_byte + leading_ws_bytes + emphasis_lead_bytes;
    let val_char_offset = seg.char_start + byte_to_char_offset(seg.text, val_byte_pos);
    Some((lhs, val_cleaned, val_char_offset))
}

fn find_kv_separator(text: &str) -> Option<usize> {
    // Prefer full-width Chinese colon `：` or ASCII `:` (skipping URL schemes like `http://` or `https://`).
    let mut best_eq: Option<usize> = None;
    for (byte_idx, ch) in text.char_indices() {
        if ch == '：' {
            return Some(byte_idx);
        }
        if ch == ':' {
            let after = &text[byte_idx + 1..];
            // Skip URL schemes (`https://`, `file://`, `s3://`).
            if after.starts_with("//") {
                continue;
            }
            // Skip clock times like `14:30`.
            let prev_digit = text[..byte_idx]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_digit());
            let next_digit = after.chars().next().is_some_and(|c| c.is_ascii_digit());
            if prev_digit && next_digit {
                continue;
            }
            return Some(byte_idx);
        }
        if ch == '=' && best_eq.is_none() && byte_idx > 0 {
            best_eq = Some(byte_idx);
        }
    }
    best_eq
}

fn next_non_empty_line<'a>(lines: &[LineSpan<'a>], start_idx: usize) -> Option<LineSpan<'a>> {
    lines
        .iter()
        .skip(start_idx)
        .find(|line| !line.text.trim().is_empty())
        .copied()
}

fn trim_with_char_offset(line: LineSpan<'_>) -> (&str, usize) {
    let trimmed_start = line.text.trim_start();
    let leading_bytes = line.text.len() - trimmed_start.len();
    let trimmed = strip_wrapping_emphasis_slice(trimmed_start.trim_end());
    let emphasis_lead = trimmed_start.find(trimmed).unwrap_or(0);
    let char_offset =
        line.char_start + byte_to_char_offset(line.text, leading_bytes + emphasis_lead);
    (trimmed, char_offset)
}

fn strip_markdown_prefix(raw: &str) -> &str {
    let mut s = raw.trim();
    // Strip markdown heading or bullet markers (`# `, `- `, `* `, `• `).
    for prefix in ["### ", "## ", "# ", "- ", "* ", "• ", "· "] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim_start();
        }
    }
    // Strip numbered list prefix like `1. ` or `2) ` or `（一）`.
    let bytes = s.as_bytes();
    let mut digit_end = 0usize;
    while digit_end < bytes.len() && bytes[digit_end].is_ascii_digit() {
        digit_end += 1;
    }
    if digit_end > 0
        && digit_end < bytes.len()
        && matches!(bytes[digit_end], b'.' | b')')
        && s.get(digit_end + 1..).is_some_and(|r| r.starts_with(' '))
    {
        s = s[digit_end + 2..].trim_start();
    }
    strip_wrapping_emphasis_slice(s)
}

fn strip_wrapping_emphasis_slice(raw: &str) -> &str {
    let s = raw.trim();
    if let Some(inner) = s.strip_prefix("**").and_then(|r| r.strip_suffix("**"))
        && !inner.is_empty()
    {
        return inner.trim();
    }
    if let Some(inner) = s.strip_prefix("__").and_then(|r| r.strip_suffix("__"))
        && !inner.is_empty()
    {
        return inner.trim();
    }
    if let Some(inner) = s.strip_prefix('`').and_then(|r| r.strip_suffix('`'))
        && !inner.is_empty()
    {
        return inner.trim();
    }
    s
}

fn match_exact_term<'a>(
    schema: &'a CompiledSchema,
    raw_label: &str,
) -> Option<(&'a CompiledField, &'a MatchTerm)> {
    let cleaned = strip_markdown_prefix(raw_label);
    let norm = normalize_term(cleaned);
    if norm.is_empty() {
        return None;
    }
    let mut best: Option<(&CompiledField, &MatchTerm, usize)> = None;
    for field in &schema.fields {
        for term in &field.terms {
            if norm == term.normalized {
                let len = term.normalized.chars().count();
                if best.is_none_or(|(_, _, best_len)| len > best_len) {
                    best = Some((field, term, len));
                }
            }
        }
    }
    best.map(|(f, t, _)| (f, t))
}

fn match_key_label<'a>(
    schema: &'a CompiledSchema,
    raw_key: &str,
) -> Option<(&'a CompiledField, &'a MatchTerm)> {
    let cleaned = strip_markdown_prefix(raw_key);
    let norm = normalize_term(cleaned);
    if norm.is_empty() {
        return None;
    }

    // 1. Exact match on full key (highest priority).
    if let Some(exact) = match_exact_term(schema, cleaned) {
        return Some(exact);
    }

    // 2. Bilingual slash-separated key, e.g. "Buyer / 买方" or "Total Amount (CIF)".
    let without_parens = strip_parenthetical_suffix(&norm);
    if without_parens != norm
        && let Some(matched) = match_normalized_exact(schema, without_parens)
    {
        return Some(matched);
    }

    for part in norm.split('/') {
        let p = strip_parenthetical_suffix(part.trim());
        if !p.is_empty()
            && let Some(matched) = match_normalized_exact(schema, p)
        {
            return Some(matched);
        }
    }

    // 3. Longest bounded term contained inside the key label.
    let mut best: Option<(&CompiledField, &MatchTerm, usize)> = None;
    for field in &schema.fields {
        for term in &field.terms {
            if term.normalized.chars().count() < 2 {
                continue;
            }
            if contains_bounded_term(&norm, &term.normalized) {
                let len = term.normalized.chars().count();
                if best.is_none_or(|(_, _, best_len)| len > best_len) {
                    best = Some((field, term, len));
                }
            }
        }
    }
    best.map(|(f, t, _)| (f, t))
}

fn match_normalized_exact<'a>(
    schema: &'a CompiledSchema,
    norm: &str,
) -> Option<(&'a CompiledField, &'a MatchTerm)> {
    for field in &schema.fields {
        for term in &field.terms {
            if norm == term.normalized {
                return Some((field, term));
            }
        }
    }
    None
}

fn strip_parenthetical_suffix(s: &str) -> &str {
    if let Some(idx) = s.find('(') {
        s[..idx].trim()
    } else {
        s.trim()
    }
}

fn contains_bounded_term(haystack: &str, needle: &str) -> bool {
    let Some(pos) = haystack.find(needle) else {
        return false;
    };
    let before_ok = match haystack[..pos].chars().next_back() {
        None => true,
        Some(ch) => {
            !ch.is_ascii_alphanumeric()
                || !needle
                    .chars()
                    .next()
                    .is_some_and(|n| n.is_ascii_alphanumeric())
        }
    };
    let after_pos = pos + needle.len();
    let after_ok = match haystack[after_pos..].chars().next() {
        None => true,
        Some(ch) => {
            !ch.is_ascii_alphanumeric()
                || !needle
                    .chars()
                    .next_back()
                    .is_some_and(|n| n.is_ascii_alphanumeric())
        }
    };
    before_ok && after_ok
}

fn match_label_prefix_with_inline_value<'a>(
    schema: &'a CompiledSchema,
    line: LineSpan<'a>,
) -> Option<(&'a CompiledField, &'a MatchTerm, &'a str, usize)> {
    let trimmed_start = line.text.trim_start();
    let lead_bytes = line.text.len() - trimmed_start.len();
    let stripped = strip_markdown_prefix(trimmed_start);
    let strip_lead_bytes = trimmed_start.find(stripped).unwrap_or(0);
    let base_byte = lead_bytes + strip_lead_bytes;

    let mut best: Option<(&CompiledField, &MatchTerm, usize, &str, usize)> = None;

    for field in &schema.fields {
        for term in &field.terms {
            let Some(after_prefix) = strip_case_insensitive_prefix(stripped, &term.display) else {
                continue;
            };
            // Must be followed by at least one whitespace character so partial words never match.
            let Some(first_after) = after_prefix.chars().next() else {
                continue;
            };
            if !first_after.is_whitespace() {
                continue;
            }
            let val_trimmed_start = after_prefix.trim_start();
            let val_cleaned = val_trimmed_start.trim_end();
            if val_cleaned.is_empty() {
                continue;
            }
            let term_bytes = stripped.len() - after_prefix.len();
            let ws_bytes = after_prefix.len() - val_trimmed_start.len();
            let val_byte = base_byte + term_bytes + ws_bytes;
            let val_char_offset = line.char_start + byte_to_char_offset(line.text, val_byte);
            let term_len = term.normalized.chars().count();
            if best.is_none_or(|(_, _, best_len, _, _)| term_len > best_len) {
                best = Some((field, term, term_len, val_cleaned, val_char_offset));
            }
        }
    }

    best.map(|(f, t, _, v, off)| (f, t, v, off))
}

fn strip_case_insensitive_prefix<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let mut text_chars = text.char_indices();
    let mut consumed_bytes = 0usize;
    for p_ch in prefix.chars() {
        let (_, t_ch) = text_chars.next()?;
        if !t_ch.to_lowercase().eq(p_ch.to_lowercase()) {
            return None;
        }
        consumed_bytes += t_ch.len_utf8();
    }
    Some(&text[consumed_bytes..])
}

#[allow(clippy::too_many_arguments)]
fn record_candidate(
    field: &CompiledField,
    term: &MatchTerm,
    match_kind: MatchKind,
    base_confidence: f64,
    source_uri: &str,
    page_no: usize,
    line: LineSpan<'_>,
    raw_value: &str,
    value_char_offset: usize,
    hints: &DocumentHints,
    max_snippet_chars: usize,
    best_candidates: &mut BTreeMap<String, Candidate>,
    parse_failures: &mut BTreeMap<String, ParseFailureNote>,
) {
    let cleaned = raw_value.trim();
    if cleaned.is_empty() {
        return;
    }

    let Some(parsed) = parse_typed_value(field.spec.field_type, cleaned, hints) else {
        parse_failures
            .entry(field.spec.key.clone())
            .or_insert_with(|| ParseFailureNote {
                page_no,
                line_no: line.line_no,
                raw_value: truncate_chars(cleaned, 64),
            });
        return;
    };

    let confidence = (base_confidence + parsed.confidence_delta).clamp(0.0, 1.0);
    // Round to 3 decimals for clean JSON and deterministic comparisons.
    let confidence = (confidence * 1000.0).round() / 1000.0;
    let score_rank = (confidence * 1000.0) as u32;

    let snippet = truncate_chars(line.text.trim(), max_snippet_chars);
    let provenance = SourceProvenance {
        source_uri: source_uri.to_string(),
        page_no,
        line_no: line.line_no,
        char_offset: value_char_offset + parsed.rel_char_offset,
        raw_snippet: snippet.clone(),
        snippet,
        confidence,
    };

    let cell = ExtractedCell {
        field_key: field.spec.key.clone(),
        field_label: field.spec.label.clone(),
        field_type: field.spec.field_type,
        value: parsed.value,
        confidence,
        matched_by: term.display.clone(),
        match_kind,
        provenance,
    };

    let candidate = Candidate { cell, score_rank };

    let should_replace = match best_candidates.get(&field.spec.key) {
        None => true,
        Some(existing) => is_better_candidate(&candidate, existing),
    };

    if should_replace {
        best_candidates.insert(field.spec.key.clone(), candidate);
    }
}

fn is_better_candidate(new: &Candidate, existing: &Candidate) -> bool {
    if new.score_rank != existing.score_rank {
        return new.score_rank > existing.score_rank;
    }
    let new_pos = (
        new.cell.provenance.page_no,
        new.cell.provenance.line_no,
        new.cell.provenance.char_offset,
    );
    let old_pos = (
        existing.cell.provenance.page_no,
        existing.cell.provenance.line_no,
        existing.cell.provenance.char_offset,
    );
    new_pos < old_pos
}

fn parse_typed_value(
    field_type: MatrixFieldType,
    raw: &str,
    hints: &DocumentHints,
) -> Option<ParsedValueSpan> {
    match field_type {
        MatrixFieldType::Text => parse_text_value(raw),
        MatrixFieldType::Number => parse_number_value(raw),
        MatrixFieldType::Currency => parse_currency_value(raw, hints),
        MatrixFieldType::Date => parse_date_value(raw),
        MatrixFieldType::Boolean => parse_boolean_value(raw),
    }
}

fn parse_text_value(raw: &str) -> Option<ParsedValueSpan> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || matches!(trimmed, "-" | "--" | "—" | "N/A" | "n/a") {
        return None;
    }
    let rel_char_offset = raw.find(trimmed).map_or(0, |b| byte_to_char_offset(raw, b));
    Some(ParsedValueSpan {
        value: ExtractedValue::Text {
            value: trimmed.to_string(),
        },
        rel_char_offset,
        confidence_delta: 0.0,
    })
}

fn parse_number_value(raw: &str) -> Option<ParsedValueSpan> {
    let (num_str, start_byte, end_byte) = find_first_number_span(raw)?;
    let base_val = parse_localized_f64(num_str)?;
    let after = &raw[end_byte..];
    let (mult, mult_bytes) = parse_magnitude_suffix(after);
    let val = base_val * mult;
    if !val.is_finite() {
        return None;
    }
    let span_end = end_byte + mult_bytes;
    let raw_slice = raw[start_byte..span_end].trim();
    let rel_char_offset = byte_to_char_offset(raw, start_byte);

    Some(ParsedValueSpan {
        value: ExtractedValue::Number {
            value: round_clean(val),
            raw: raw_slice.to_string(),
        },
        rel_char_offset,
        confidence_delta: 0.01,
    })
}

fn parse_currency_value(raw: &str, hints: &DocumentHints) -> Option<ParsedValueSpan> {
    let (num_str, num_start, num_end) = find_first_number_span(raw)?;
    let base_val = parse_localized_f64(num_str)?;

    let before = &raw[..num_start];
    let after = &raw[num_end..];
    let (mut mult, mult_bytes) = parse_magnitude_suffix(after);
    if (mult - 1.0).abs() < f64::EPSILON && (hints.magnitude_multiplier - 1.0).abs() > f64::EPSILON
    {
        mult = hints.magnitude_multiplier;
    }

    let amount = round_clean(base_val * mult);
    if !amount.is_finite() {
        return None;
    }
    let minor_units = (amount * 100.0).round() as i64;

    let prefix_ccy = detect_currency_prefix_with_start(before);
    let suffix_ccy = detect_currency_code(after);

    let (currency, span_start, span_end, confidence_delta) =
        if let Some((code, sym_byte_start)) = prefix_ccy {
            (code.to_string(), sym_byte_start, num_end + mult_bytes, 0.02)
        } else if let Some(code) = suffix_ccy {
            let suffix_end = find_currency_suffix_end(after).unwrap_or(mult_bytes);
            (
                code.to_string(),
                num_start,
                num_end + suffix_end.max(mult_bytes),
                0.02,
            )
        } else if let Some(hint_ccy) = &hints.currency {
            (hint_ccy.clone(), num_start, num_end + mult_bytes, -0.02)
        } else {
            (
                "UNKNOWN".to_string(),
                num_start,
                num_end + mult_bytes,
                -0.06,
            )
        };

    let raw_slice = raw[span_start..span_end].trim();
    let rel_char_offset = byte_to_char_offset(raw, span_start);

    Some(ParsedValueSpan {
        value: ExtractedValue::Currency {
            amount,
            minor_units,
            currency,
            raw: raw_slice.to_string(),
        },
        rel_char_offset,
        confidence_delta,
    })
}

fn find_first_number_span(text: &str) -> Option<(&str, usize, usize)> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let is_neg_start = bytes[i] == b'-' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit);
        if bytes[i].is_ascii_digit() || is_neg_start {
            let start = i;
            if is_neg_start {
                i += 1;
            }
            while i < bytes.len() {
                let b = bytes[i];
                let is_sep =
                    (b == b',' || b == b'.') && bytes.get(i + 1).is_some_and(u8::is_ascii_digit);
                if b.is_ascii_digit() || is_sep {
                    i += 1;
                } else {
                    break;
                }
            }
            return Some((&text[start..i], start, i));
        }
        if let Some(ch) = text[i..].chars().next() {
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    None
}

fn parse_localized_f64(raw: &str) -> Option<f64> {
    let has_comma = raw.contains(',');
    let has_dot = raw.contains('.');

    let normalized = if has_comma && has_dot {
        // Determine whether `.` or `,` is the decimal separator based on rightmost occurrence.
        let last_comma = raw.rfind(',');
        let last_dot = raw.rfind('.');
        match (last_comma, last_dot) {
            (Some(c), Some(d)) if c > d => {
                // European style: `12.500,50` -> `12500.50`
                raw.replace('.', "").replace(',', ".")
            }
            _ => {
                // Standard style: `12,500.50` -> `12500.50`
                raw.replace(',', "")
            }
        }
    } else if has_comma {
        // Check if single comma with 1-2 trailing digits (European decimal `125,50`) vs thousands (`12,500`).
        let parts: Vec<&str> = raw.split(',').collect();
        if parts.len() == 2 && (1..=2).contains(&parts[1].len()) {
            raw.replace(',', ".")
        } else {
            raw.replace(',', "")
        }
    } else {
        raw.to_string()
    };

    normalized.parse::<f64>().ok()
}

fn parse_magnitude_suffix(after: &str) -> (f64, usize) {
    let trimmed = after.trim_start();
    let ws_bytes = after.len() - trimmed.len();

    let zh_units: &[(&str, f64)] = &[
        ("亿元整", 100_000_000.0),
        ("亿元", 100_000_000.0),
        ("亿", 100_000_000.0),
        ("万元整", 10_000.0),
        ("万元", 10_000.0),
        ("万", 10_000.0),
        ("千元整", 1_000.0),
        ("千元", 1_000.0),
        ("千", 1_000.0),
        ("元整", 1.0),
        ("元", 1.0),
    ];
    for &(unit, mult) in zh_units {
        if trimmed.starts_with(unit) {
            return (mult, ws_bytes + unit.len());
        }
    }

    let en_units: &[(&str, f64)] = &[
        ("billion", 1_000_000_000.0),
        ("million", 1_000_000.0),
        ("thousand", 1_000.0),
        ("bn", 1_000_000_000.0),
        ("mn", 1_000_000.0),
        ("b", 1_000_000_000.0),
        ("m", 1_000_000.0),
        ("k", 1_000.0),
    ];
    for &(unit, mult) in en_units {
        if let Some(rest) = strip_case_insensitive_prefix(trimmed, unit) {
            let boundary_ok = rest.chars().next().is_none_or(|c| !c.is_ascii_alphabetic());
            if boundary_ok {
                return (mult, ws_bytes + unit.len());
            }
        }
    }

    (1.0, 0)
}

const CURRENCY_PATTERNS: &[(&str, &str)] = &[
    ("新加坡元", "SGD"),
    ("人民币", "CNY"),
    ("新台币", "TWD"),
    ("美元", "USD"),
    ("美金", "USD"),
    ("欧元", "EUR"),
    ("英镑", "GBP"),
    ("港币", "HKD"),
    ("日元", "JPY"),
    ("新币", "SGD"),
    ("澳元", "AUD"),
    ("加元", "CAD"),
    ("瑞郎", "CHF"),
    ("韩元", "KRW"),
    ("US$", "USD"),
    ("HK$", "HKD"),
    ("NT$", "TWD"),
    ("JP¥", "JPY"),
    ("S$", "SGD"),
    ("A$", "AUD"),
    ("C$", "CAD"),
    ("CNY", "CNY"),
    ("RMB", "CNY"),
    ("USD", "USD"),
    ("EUR", "EUR"),
    ("GBP", "GBP"),
    ("HKD", "HKD"),
    ("JPY", "JPY"),
    ("SGD", "SGD"),
    ("AUD", "AUD"),
    ("CAD", "CAD"),
    ("CHF", "CHF"),
    ("KRW", "KRW"),
    ("TWD", "TWD"),
    ("￥", "CNY"),
    ("¥", "CNY"),
    ("$", "USD"),
    ("€", "EUR"),
    ("£", "GBP"),
    ("₩", "KRW"),
    ("元", "CNY"),
];

fn detect_currency_code(text: &str) -> Option<&'static str> {
    let upper = text.to_uppercase();
    for &(pat, code) in CURRENCY_PATTERNS {
        let pat_upper = pat.to_uppercase();
        if let Some(pos) = upper.find(&pat_upper) {
            if pat.is_ascii() && pat.chars().all(|c| c.is_ascii_alphabetic()) {
                let before_ok = upper[..pos]
                    .chars()
                    .next_back()
                    .is_none_or(|c| !c.is_ascii_alphabetic());
                let after_ok = upper[pos + pat_upper.len()..]
                    .chars()
                    .next()
                    .is_none_or(|c| !c.is_ascii_alphabetic());
                if !before_ok || !after_ok {
                    continue;
                }
            }
            return Some(code);
        }
    }
    None
}

fn detect_currency_prefix_with_start(before: &str) -> Option<(&'static str, usize)> {
    let upper = before.to_uppercase();
    let mut best: Option<(&'static str, usize, usize)> = None;
    for &(pat, code) in CURRENCY_PATTERNS {
        let pat_upper = pat.to_uppercase();
        if let Some(pos) = upper.rfind(&pat_upper) {
            if pat.is_ascii() && pat.chars().all(|c| c.is_ascii_alphabetic()) {
                let before_ok = upper[..pos]
                    .chars()
                    .next_back()
                    .is_none_or(|c| !c.is_ascii_alphabetic());
                let after_ok = upper[pos + pat_upper.len()..]
                    .chars()
                    .next()
                    .is_none_or(|c| !c.is_ascii_alphabetic());
                if !before_ok || !after_ok {
                    continue;
                }
            }
            if !before.is_char_boundary(pos) {
                continue;
            }
            // Prefer token ending closest to the number; break ties by longest match (smallest start).
            let end_pos = pos + pat.len();
            if best.is_none_or(|(_, b_start, b_end)| {
                end_pos > b_end || (end_pos == b_end && pos < b_start)
            }) {
                best = Some((code, pos, end_pos));
            }
        }
    }
    best.map(|(code, start, _)| (code, start))
}

fn find_currency_suffix_end(after: &str) -> Option<usize> {
    let upper = after.to_uppercase();
    for &(pat, _) in CURRENCY_PATTERNS {
        let pat_upper = pat.to_uppercase();
        if let Some(pos) = upper.find(&pat_upper) {
            let end = pos + pat.len();
            if after.is_char_boundary(end) {
                return Some(end);
            }
        }
    }
    None
}

fn parse_date_value(raw: &str) -> Option<ParsedValueSpan> {
    // Normalize full-width digits (`０-９`) into ASCII while tracking exact char indices.
    let ascii_digits: String = raw
        .chars()
        .map(|ch| {
            if ('０'..='９').contains(&ch) {
                char::from(b'0' + (ch as u32 - '０' as u32) as u8)
            } else {
                ch
            }
        })
        .collect();

    if let Some((date, char_start, char_len)) = find_iso_or_ymd_date(&ascii_digits) {
        let raw_token = slice_chars(raw, char_start, char_len);
        return Some(ParsedValueSpan {
            value: ExtractedValue::Date {
                iso_date: date.format("%Y-%m-%d").to_string(),
                raw: raw_token,
            },
            rel_char_offset: char_start,
            confidence_delta: 0.02,
        });
    }

    if let Some((date, char_start, char_len)) = find_chinese_date(&ascii_digits) {
        let raw_token = slice_chars(raw, char_start, char_len);
        return Some(ParsedValueSpan {
            value: ExtractedValue::Date {
                iso_date: date.format("%Y-%m-%d").to_string(),
                raw: raw_token,
            },
            rel_char_offset: char_start,
            confidence_delta: 0.02,
        });
    }

    if let Some((date, char_start, char_len)) = find_english_month_date(&ascii_digits) {
        let raw_token = slice_chars(raw, char_start, char_len);
        return Some(ParsedValueSpan {
            value: ExtractedValue::Date {
                iso_date: date.format("%Y-%m-%d").to_string(),
                raw: raw_token,
            },
            rel_char_offset: char_start,
            confidence_delta: 0.01,
        });
    }

    if let Some((date, char_start, char_len)) = find_dmy_or_mdy_date(&ascii_digits) {
        let raw_token = slice_chars(raw, char_start, char_len);
        return Some(ParsedValueSpan {
            value: ExtractedValue::Date {
                iso_date: date.format("%Y-%m-%d").to_string(),
                raw: raw_token,
            },
            rel_char_offset: char_start,
            confidence_delta: 0.0,
        });
    }

    None
}

fn find_iso_or_ymd_date(s: &str) -> Option<(NaiveDate, usize, usize)> {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    for i in 0..n {
        if i + 8 > n {
            break;
        }
        if i > 0 && chars[i - 1].is_ascii_digit() {
            continue;
        }
        if !chars[i..i + 4].iter().all(char::is_ascii_digit) {
            continue;
        }
        let year_str: String = chars[i..i + 4].iter().collect();
        let Ok(year) = year_str.parse::<i32>() else {
            continue;
        };
        if !(1900..=2199).contains(&year) {
            continue;
        }
        let sep1 = chars[i + 4];
        if !matches!(sep1, '-' | '/' | '.') {
            continue;
        }
        let Some((month, m_end)) = read_1_or_2_digits(&chars, i + 5) else {
            continue;
        };
        if m_end >= n || chars[m_end] != sep1 {
            continue;
        }
        let Some((day, d_end)) = read_1_or_2_digits(&chars, m_end + 1) else {
            continue;
        };
        if d_end < n && chars[d_end].is_ascii_digit() {
            continue;
        }
        if let Some(date) = NaiveDate::from_ymd_opt(year, month, day) {
            return Some((date, i, d_end - i));
        }
    }
    None
}

fn find_chinese_date(s: &str) -> Option<(NaiveDate, usize, usize)> {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    for i in 0..n {
        if i + 7 > n {
            break;
        }
        if !chars[i..i + 4].iter().all(char::is_ascii_digit) {
            continue;
        }
        let year_str: String = chars[i..i + 4].iter().collect();
        let Ok(year) = year_str.parse::<i32>() else {
            continue;
        };
        if !(1900..=2199).contains(&year) {
            continue;
        }
        let mut p = skip_ws_chars(&chars, i + 4);
        if p >= n || chars[p] != '年' {
            continue;
        }
        p = skip_ws_chars(&chars, p + 1);
        let Some((month, m_end)) = read_1_or_2_digits(&chars, p) else {
            continue;
        };
        p = skip_ws_chars(&chars, m_end);
        if p >= n || chars[p] != '月' {
            continue;
        }
        p = skip_ws_chars(&chars, p + 1);
        let Some((day, d_end)) = read_1_or_2_digits(&chars, p) else {
            continue;
        };
        p = skip_ws_chars(&chars, d_end);
        let end = if p < n && (chars[p] == '日' || chars[p] == '号') {
            p + 1
        } else {
            d_end
        };
        if let Some(date) = NaiveDate::from_ymd_opt(year, month, day) {
            return Some((date, i, end - i));
        }
    }
    None
}

fn find_english_month_date(s: &str) -> Option<(NaiveDate, usize, usize)> {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();

    // Tokenize into alphanumeric words with char spans.
    let mut tokens: Vec<(usize, usize, String)> = Vec::new();
    let mut i = 0usize;
    while i < n {
        if chars[i].is_ascii_alphanumeric() {
            let start = i;
            while i < n && chars[i].is_ascii_alphanumeric() {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            tokens.push((start, i, word));
        } else {
            i += 1;
        }
    }

    // Pattern 1: Month Day[,] Year (e.g., "Mar 18, 2026", "March 18th 2026")
    for w in tokens.windows(3) {
        if let Some(month) = parse_english_month(&w[0].2)
            && let Some(day) = parse_day_with_ordinal(&w[1].2)
            && let Ok(year) = w[2].2.parse::<i32>()
            && (1900..=2199).contains(&year)
            && let Some(date) = NaiveDate::from_ymd_opt(year, month, day)
        {
            return Some((date, w[0].0, w[2].1 - w[0].0));
        }
        // Pattern 2: Day Month Year (e.g., "18 Mar 2026", "18-March-2026")
        if let Some(day) = parse_day_with_ordinal(&w[0].2)
            && let Some(month) = parse_english_month(&w[1].2)
            && let Ok(year) = w[2].2.parse::<i32>()
            && (1900..=2199).contains(&year)
            && let Some(date) = NaiveDate::from_ymd_opt(year, month, day)
        {
            return Some((date, w[0].0, w[2].1 - w[0].0));
        }
    }
    None
}

fn find_dmy_or_mdy_date(s: &str) -> Option<(NaiveDate, usize, usize)> {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    for i in 0..n {
        if i > 0 && chars[i - 1].is_ascii_digit() {
            continue;
        }
        let Some((first, f_end)) = read_1_or_2_digits(&chars, i) else {
            continue;
        };
        if f_end >= n {
            continue;
        }
        let sep = chars[f_end];
        if !matches!(sep, '/' | '.') {
            continue;
        }
        let Some((second, s_end)) = read_1_or_2_digits(&chars, f_end + 1) else {
            continue;
        };
        if s_end >= n || chars[s_end] != sep {
            continue;
        }
        let y_start = s_end + 1;
        if y_start + 4 > n || !chars[y_start..y_start + 4].iter().all(char::is_ascii_digit) {
            continue;
        }
        if y_start + 4 < n && chars[y_start + 4].is_ascii_digit() {
            continue;
        }
        let year_str: String = chars[y_start..y_start + 4].iter().collect();
        let Ok(year) = year_str.parse::<i32>() else {
            continue;
        };
        if !(1900..=2199).contains(&year) {
            continue;
        }

        let date = if sep == '.' || first > 12 {
            // DD.MM.YYYY or unambiguous DD/MM/YYYY
            NaiveDate::from_ymd_opt(year, second, first)
        } else {
            // MM/DD/YYYY default for slash dates
            NaiveDate::from_ymd_opt(year, first, second)
        };
        if let Some(valid) = date {
            return Some((valid, i, (y_start + 4) - i));
        }
    }
    None
}

fn read_1_or_2_digits(chars: &[char], start: usize) -> Option<(u32, usize)> {
    if start >= chars.len() || !chars[start].is_ascii_digit() {
        return None;
    }
    let mut end = start + 1;
    if end < chars.len() && chars[end].is_ascii_digit() {
        end += 1;
    }
    let s: String = chars[start..end].iter().collect();
    let val = s.parse::<u32>().ok()?;
    Some((val, end))
}

fn skip_ws_chars(chars: &[char], mut idx: usize) -> usize {
    while idx < chars.len() && chars[idx].is_whitespace() {
        idx += 1;
    }
    idx
}

fn parse_english_month(token: &str) -> Option<u32> {
    match token.to_ascii_lowercase().as_str() {
        "jan" | "january" => Some(1),
        "feb" | "february" => Some(2),
        "mar" | "march" => Some(3),
        "apr" | "april" => Some(4),
        "may" => Some(5),
        "jun" | "june" => Some(6),
        "jul" | "july" => Some(7),
        "aug" | "august" => Some(8),
        "sep" | "sept" | "september" => Some(9),
        "oct" | "october" => Some(10),
        "nov" | "november" => Some(11),
        "dec" | "december" => Some(12),
        _ => None,
    }
}

fn parse_day_with_ordinal(token: &str) -> Option<u32> {
    let lower = token.to_ascii_lowercase();
    let digits = lower
        .strip_suffix("st")
        .or_else(|| lower.strip_suffix("nd"))
        .or_else(|| lower.strip_suffix("rd"))
        .or_else(|| lower.strip_suffix("th"))
        .unwrap_or(&lower);
    if digits.is_empty() || digits.len() > 2 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let day = digits.parse::<u32>().ok()?;
    if (1..=31).contains(&day) {
        Some(day)
    } else {
        None
    }
}

fn parse_boolean_value(raw: &str) -> Option<ParsedValueSpan> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = normalize_term(trimmed);
    let rel_char_offset = raw.find(trimmed).map_or(0, |b| byte_to_char_offset(raw, b));

    // Check negative tokens first so "unpaid" / "未付" / "不含税" / "not signed" never trigger positive matches.
    const EXACT_FALSE: &[&str] = &[
        "false",
        "no",
        "n",
        "0",
        "off",
        "unpaid",
        "unsigned",
        "not signed",
        "pending",
        "rejected",
        "excluded",
        "disabled",
        "inactive",
        "none",
        "no auto-renewal",
        "no automatic renewal",
        "否",
        "未付",
        "未支付",
        "未签",
        "未签署",
        "未签字",
        "待签字",
        "未盖章",
        "未确认",
        "不含税",
        "不包含",
        "无",
        "关闭",
        "不适用",
        "不自动续约",
        "不通过",
        "拒绝",
        "✗",
        "✘",
        "☐",
    ];
    const EXACT_TRUE: &[&str] = &[
        "true",
        "yes",
        "y",
        "1",
        "on",
        "paid",
        "signed",
        "confirmed",
        "approved",
        "included",
        "enabled",
        "active",
        "applicable",
        "required",
        "auto-renew",
        "automatic renewal",
        "是",
        "已付",
        "已支付",
        "已签",
        "已签署",
        "已签字",
        "已签字盖章",
        "已盖章",
        "已确认",
        "已批准",
        "含税",
        "包含",
        "有",
        "开启",
        "适用",
        "自动续约",
        "通过",
        "同意",
        "✓",
        "✔",
        "☑",
    ];

    for &tok in EXACT_FALSE {
        if lower == tok {
            return Some(ParsedValueSpan {
                value: ExtractedValue::Boolean {
                    value: false,
                    raw: trimmed.to_string(),
                },
                rel_char_offset,
                confidence_delta: 0.02,
            });
        }
    }
    for &tok in EXACT_TRUE {
        if lower == tok {
            return Some(ParsedValueSpan {
                value: ExtractedValue::Boolean {
                    value: true,
                    raw: trimmed.to_string(),
                },
                rel_char_offset,
                confidence_delta: 0.02,
            });
        }
    }

    // Phrase-level fallback for descriptive boolean cells like "Yes (signed by director)" or "未签署（草稿）".
    const PHRASE_FALSE: &[&str] = &[
        "not signed",
        "unsigned",
        "unpaid",
        "no auto-renewal",
        "does not automatically renew",
        "未签署",
        "未签字",
        "待签字",
        "未支付",
        "未付",
        "不含税",
        "不自动续约",
    ];
    const PHRASE_TRUE: &[&str] = &[
        "yes",
        "signed by",
        "duly executed",
        "paid in full",
        "automatically renew",
        "已签署",
        "已签字",
        "已支付",
        "已付",
        "含税",
        "自动续约",
    ];

    for &phrase in PHRASE_FALSE {
        if contains_bounded_term(&lower, phrase) {
            return Some(ParsedValueSpan {
                value: ExtractedValue::Boolean {
                    value: false,
                    raw: trimmed.to_string(),
                },
                rel_char_offset,
                confidence_delta: -0.02,
            });
        }
    }
    for &phrase in PHRASE_TRUE {
        if contains_bounded_term(&lower, phrase) {
            return Some(ParsedValueSpan {
                value: ExtractedValue::Boolean {
                    value: true,
                    raw: trimmed.to_string(),
                },
                rel_char_offset,
                confidence_delta: -0.02,
            });
        }
    }

    None
}

fn byte_to_char_offset(text: &str, byte_idx: usize) -> usize {
    let clamped = byte_idx.min(text.len());
    text[..clamped].chars().count()
}

fn slice_chars(text: &str, char_start: usize, char_len: usize) -> String {
    text.chars().skip(char_start).take(char_len).collect()
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn round_clean(val: f64) -> f64 {
    (val * 10_000.0).round() / 10_000.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::MatrixFieldSpec;

    fn trade_invoice_schema() -> MatrixTableSchema {
        MatrixTableSchema {
            table_name: "foreign_trade_docs".to_string(),
            fields: vec![
                MatrixFieldSpec {
                    key: "doc_no".to_string(),
                    label: "Invoice No.".to_string(),
                    field_type: MatrixFieldType::Text,
                    aliases: vec![
                        "PI No.".to_string(),
                        "B/L No.".to_string(),
                        "合同编号".to_string(),
                        "发票编号".to_string(),
                    ],
                    required: true,
                },
                MatrixFieldSpec {
                    key: "buyer".to_string(),
                    label: "Buyer".to_string(),
                    field_type: MatrixFieldType::Text,
                    aliases: vec!["买方".to_string(), "Consignee".to_string()],
                    required: true,
                },
                MatrixFieldSpec {
                    key: "total_amount".to_string(),
                    label: "Total Amount".to_string(),
                    field_type: MatrixFieldType::Currency,
                    aliases: vec![
                        "合同总金额".to_string(),
                        "含税总金额".to_string(),
                        "Grand Total".to_string(),
                    ],
                    required: true,
                },
                MatrixFieldSpec {
                    key: "doc_date".to_string(),
                    label: "Invoice Date".to_string(),
                    field_type: MatrixFieldType::Date,
                    aliases: vec![
                        "签订日期".to_string(),
                        "开票日期".to_string(),
                        "Shipment Date".to_string(),
                    ],
                    required: true,
                },
                MatrixFieldSpec {
                    key: "quantity".to_string(),
                    label: "Quantity".to_string(),
                    field_type: MatrixFieldType::Number,
                    aliases: vec!["采购数量".to_string(), "Qty".to_string()],
                    required: false,
                },
                MatrixFieldSpec {
                    key: "signed".to_string(),
                    label: "Signed".to_string(),
                    field_type: MatrixFieldType::Boolean,
                    aliases: vec!["签署状态".to_string(), "已签字".to_string()],
                    required: false,
                },
            ],
        }
    }

    #[tokio::test]
    async fn extracts_bilingual_invoice_and_contract_with_exact_provenance()
    -> Result<(), Box<dyn std::error::Error>> {
        let en_page_1 = "\
COMMERCIAL INVOICE
Invoice No.: INV-2026-0891
Buyer: Nordic Precision GmbH
Invoice Date: March 18, 2026
Quantity: 2,500 PCS
Signed: Yes
";
        let en_page_2 = "\
SUMMARY
| Field | Value |
| --- | --- |
| Grand Total | USD 125,400.50 |
";
        let zh_contract = "\
采购合同
合同编号：HT-2026-SH-008
买方：深圳智造科技有限公司
签订日期：2026年05月20日
采购数量：1.5万
含税总金额：人民币 38.5万元
签署状态：未签署
";

        let req = BatchExtractRequest {
            schema: trade_invoice_schema(),
            documents: vec![
                DocumentInput {
                    doc_id: "doc-en-inv".to_string(),
                    source_uri: "s3://docs/inv-2026-0891.pdf".to_string(),
                    title: Some("Commercial Invoice 0891".to_string()),
                    content: None,
                    pages: vec![
                        PageInput {
                            page_no: 1,
                            text: en_page_1.to_string(),
                        },
                        PageInput {
                            page_no: 2,
                            text: en_page_2.to_string(),
                        },
                    ],
                },
                DocumentInput {
                    doc_id: "doc-zh-contract".to_string(),
                    source_uri: "file:///contracts/HT-2026-SH-008.md".to_string(),
                    title: Some("深圳智造采购合同".to_string()),
                    content: Some(zh_contract.to_string()),
                    pages: Vec::new(),
                },
            ],
            options: BatchExtractOptions {
                max_concurrency: 4,
                max_snippet_chars: 160,
            },
        };

        let result = extract_batch(req).await?;
        assert_eq!(result.table_name, "foreign_trade_docs");
        assert_eq!(result.stats.total_documents, 2);
        assert_eq!(result.stats.complete_documents, 2);
        assert_eq!(result.stats.incomplete_documents, 0);
        assert_eq!(result.stats.total_missing_required, 0);

        // Verify EN invoice values + exact char offsets on page 1 and page 2.
        let en_row = &result.rows[0];
        assert_eq!(en_row.doc_id, "doc-en-inv");
        assert!(en_row.complete);

        let inv_cell = en_row
            .cells
            .get("doc_no")
            .ok_or("missing doc_no cell in EN invoice")?;
        assert_eq!(
            inv_cell.value,
            ExtractedValue::Text {
                value: "INV-2026-0891".to_string()
            }
        );
        assert_eq!(inv_cell.provenance.page_no, 1);
        assert_eq!(inv_cell.provenance.line_no, 2);
        let slice_from_offset: String = en_page_1
            .chars()
            .skip(inv_cell.provenance.char_offset)
            .take("INV-2026-0891".chars().count())
            .collect();
        assert_eq!(slice_from_offset, "INV-2026-0891");

        let amt_cell = en_row
            .cells
            .get("total_amount")
            .ok_or("missing total_amount cell in EN invoice")?;
        assert_eq!(
            amt_cell.value,
            ExtractedValue::Currency {
                amount: 125_400.5,
                minor_units: 12_540_050,
                currency: "USD".to_string(),
                raw: "USD 125,400.50".to_string(),
            }
        );
        assert_eq!(amt_cell.match_kind, MatchKind::MarkdownTable);
        assert_eq!(amt_cell.provenance.page_no, 2);
        assert_eq!(amt_cell.provenance.line_no, 4);
        let amt_slice: String = en_page_2
            .chars()
            .skip(amt_cell.provenance.char_offset)
            .take("USD 125,400.50".chars().count())
            .collect();
        assert_eq!(amt_slice, "USD 125,400.50");

        let date_cell = en_row
            .cells
            .get("doc_date")
            .ok_or("missing doc_date cell in EN invoice")?;
        assert_eq!(
            date_cell.value,
            ExtractedValue::Date {
                iso_date: "2026-03-18".to_string(),
                raw: "March 18, 2026".to_string(),
            }
        );

        let qty_cell = en_row
            .cells
            .get("quantity")
            .ok_or("missing quantity cell in EN invoice")?;
        assert_eq!(
            qty_cell.value,
            ExtractedValue::Number {
                value: 2500.0,
                raw: "2,500".to_string(),
            }
        );

        let signed_cell = en_row
            .cells
            .get("signed")
            .ok_or("missing signed cell in EN invoice")?;
        assert_eq!(
            signed_cell.value,
            ExtractedValue::Boolean {
                value: true,
                raw: "Yes".to_string(),
            }
        );

        // Verify ZH contract values + exact multibyte UTF-8 char offsets.
        let zh_row = &result.rows[1];
        assert_eq!(zh_row.doc_id, "doc-zh-contract");
        assert!(zh_row.complete);

        let zh_amt = zh_row
            .cells
            .get("total_amount")
            .ok_or("missing total_amount in ZH contract")?;
        assert_eq!(
            zh_amt.value,
            ExtractedValue::Currency {
                amount: 385_000.0,
                minor_units: 38_500_000,
                currency: "CNY".to_string(),
                raw: "人民币 38.5万元".to_string(),
            }
        );
        assert_eq!(zh_amt.provenance.page_no, 1);
        assert_eq!(zh_amt.provenance.line_no, 6);
        let zh_amt_slice: String = zh_contract
            .chars()
            .skip(zh_amt.provenance.char_offset)
            .take("人民币 38.5万元".chars().count())
            .collect();
        assert_eq!(zh_amt_slice, "人民币 38.5万元");

        let zh_date = zh_row
            .cells
            .get("doc_date")
            .ok_or("missing doc_date in ZH contract")?;
        assert_eq!(
            zh_date.value,
            ExtractedValue::Date {
                iso_date: "2026-05-20".to_string(),
                raw: "2026年05月20日".to_string(),
            }
        );
        let zh_date_slice: String = zh_contract
            .chars()
            .skip(zh_date.provenance.char_offset)
            .take("2026年05月20日".chars().count())
            .collect();
        assert_eq!(zh_date_slice, "2026年05月20日");

        let zh_signed = zh_row
            .cells
            .get("signed")
            .ok_or("missing signed in ZH contract")?;
        assert_eq!(
            zh_signed.value,
            ExtractedValue::Boolean {
                value: false,
                raw: "未签署".to_string(),
            }
        );

        Ok(())
    }

    #[tokio::test]
    async fn extracts_horizontal_markdown_table_and_next_line_label_values()
    -> Result<(), Box<dyn std::error::Error>> {
        let bl_doc = "\
OCEAN BILL OF LADING
B/L No.
MAEU918273645

| Consignee | Shipment Date | Total Amount | Qty |
| --- | --- | --- | --- |
| Pacific Horizon Imports | 18-Apr-2026 | EUR 12.500,50 | 420 MT |
";
        let req = BatchExtractRequest {
            schema: trade_invoice_schema(),
            documents: vec![DocumentInput {
                doc_id: "doc-bl-1".to_string(),
                source_uri: "kb://shipping/bl-918273645.md".to_string(),
                title: None,
                content: Some(bl_doc.to_string()),
                pages: Vec::new(),
            }],
            options: BatchExtractOptions::default(),
        };

        let result = extract_batch(req).await?;
        let row = &result.rows[0];
        assert!(row.complete, "missing: {:?}", row.missing_required_fields);

        let bl_no = row.cells.get("doc_no").ok_or("missing doc_no")?;
        assert_eq!(bl_no.match_kind, MatchKind::LabelLine);
        assert_eq!(bl_no.provenance.line_no, 3);
        assert_eq!(
            bl_no.value,
            ExtractedValue::Text {
                value: "MAEU918273645".to_string()
            }
        );

        let amt = row
            .cells
            .get("total_amount")
            .ok_or("missing total_amount")?;
        assert_eq!(
            amt.value,
            ExtractedValue::Currency {
                amount: 12_500.5,
                minor_units: 1_250_050,
                currency: "EUR".to_string(),
                raw: "EUR 12.500,50".to_string(),
            }
        );

        let date = row.cells.get("doc_date").ok_or("missing doc_date")?;
        assert_eq!(
            date.value,
            ExtractedValue::Date {
                iso_date: "2026-04-18".to_string(),
                raw: "18-Apr-2026".to_string(),
            }
        );

        Ok(())
    }

    #[tokio::test]
    async fn reports_missing_required_fields_and_typed_parse_failures_cleanly()
    -> Result<(), Box<dyn std::error::Error>> {
        let incomplete_doc = "\
PROFORMA INVOICE
PI No.: PI-2026-777
Invoice Date: TBD
";
        let req = BatchExtractRequest {
            schema: trade_invoice_schema(),
            documents: vec![DocumentInput {
                doc_id: "doc-incomplete".to_string(),
                source_uri: "file:///drafts/pi-777.txt".to_string(),
                title: None,
                content: Some(incomplete_doc.to_string()),
                pages: Vec::new(),
            }],
            options: BatchExtractOptions::default(),
        };

        let result = extract_batch(req).await?;
        assert_eq!(result.stats.complete_documents, 0);
        assert_eq!(result.stats.incomplete_documents, 1);
        assert_eq!(result.stats.total_missing_required, 3);

        let row = &result.rows[0];
        assert!(!row.complete);
        let missing_keys: Vec<&str> = row
            .missing_required_fields
            .iter()
            .map(|d| d.field_key.as_str())
            .collect();
        assert_eq!(missing_keys, vec!["buyer", "total_amount", "doc_date"]);

        let date_diag = row
            .missing_required_fields
            .iter()
            .find(|d| d.field_key == "doc_date")
            .ok_or("expected doc_date diagnostic")?;
        assert!(
            date_diag.reason.contains("could not be parsed as date"),
            "unexpected diagnostic reason: {}",
            date_diag.reason
        );

        Ok(())
    }

    #[tokio::test]
    async fn concurrent_batch_extraction_is_deterministic_across_concurrency_levels()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut docs = Vec::with_capacity(48);
        for i in 0..48usize {
            let content = if i % 2 == 0 {
                format!(
                    "QUOTATION\nPI No.: PI-2026-{i:04}\nBuyer: Global Partner {i}\nCurrency: USD\nInvoice Date: 2026-06-{:02}\nTotal Amount: {:01}.50\nQuantity: {}\nSigned: true\n",
                    (i % 28) + 1,
                    1000 + i * 75,
                    10 + i
                )
            } else {
                format!(
                    "报价单\n合同编号：QT-2026-{i:04}\n买方：华东供应链{i}号公司\n开票日期：2026年07月{:02}日\n含税总金额：¥{},000.00\n采购数量：{}\n签署状态：已签字\n",
                    (i % 28) + 1,
                    20 + i,
                    50 + i
                )
            };
            docs.push(DocumentInput {
                doc_id: format!("batch-doc-{i:03}"),
                source_uri: format!("s3://batch/doc-{i:03}.txt"),
                title: Some(format!("Doc {i}")),
                content: Some(content),
                pages: Vec::new(),
            });
        }

        let schema = trade_invoice_schema();
        let serial = extract_batch(BatchExtractRequest {
            schema: schema.clone(),
            documents: docs.clone(),
            options: BatchExtractOptions {
                max_concurrency: 1,
                max_snippet_chars: 160,
            },
        })
        .await?;

        let parallel_8 = extract_batch(BatchExtractRequest {
            schema: schema.clone(),
            documents: docs.clone(),
            options: BatchExtractOptions {
                max_concurrency: 8,
                max_snippet_chars: 160,
            },
        })
        .await?;

        let parallel_16 = extract_batch(BatchExtractRequest {
            schema,
            documents: docs,
            options: BatchExtractOptions {
                max_concurrency: 16,
                max_snippet_chars: 160,
            },
        })
        .await?;

        assert_eq!(serial.rows.len(), 48);
        assert_eq!(serial.stats.complete_documents, 48);
        assert_eq!(serial.rows, parallel_8.rows);
        assert_eq!(serial.rows, parallel_16.rows);
        assert_eq!(parallel_8.stats.max_concurrency_used, 8);
        assert_eq!(parallel_16.stats.max_concurrency_used, 16);

        Ok(())
    }

    #[tokio::test]
    async fn uses_document_currency_hint_and_rejects_invalid_calendar_dates()
    -> Result<(), Box<dyn std::error::Error>> {
        let doc_text = "\
Currency: GBP
Invoice No.: INV-UK-9
Buyer: Thames Robotics Ltd
Invoice Date: 2026-02-30
Total Amount: 9,450.25
";
        let req = BatchExtractRequest {
            schema: trade_invoice_schema(),
            documents: vec![DocumentInput {
                doc_id: "doc-uk-9".to_string(),
                source_uri: "file:///uk/inv-9.txt".to_string(),
                title: None,
                content: Some(doc_text.to_string()),
                pages: Vec::new(),
            }],
            options: BatchExtractOptions::default(),
        };

        let result = extract_batch(req).await?;
        let row = &result.rows[0];
        assert!(!row.complete);
        assert!(
            row.missing_required_fields
                .iter()
                .any(|d| d.field_key == "doc_date")
        );

        let amt = row
            .cells
            .get("total_amount")
            .ok_or("missing total_amount")?;
        assert_eq!(
            amt.value,
            ExtractedValue::Currency {
                amount: 9_450.25,
                minor_units: 945_025,
                currency: "GBP".to_string(),
                raw: "9,450.25".to_string(),
            }
        );

        Ok(())
    }

    #[tokio::test]
    async fn extracts_multi_segment_lines_markdown_bullets_fullwidth_dates_and_formfeed_pages()
    -> Result<(), Box<dyn std::error::Error>> {
        let doc_text = "\
- **Invoice No.**: INV-MULTI-1 | Buyer / 买方: Zenith Corp
1. **开票日期**：２０２６年０８月０９日；采购数量：100 May
\u{000c}Grand Total   USD 1.25M
签署状态：已签字盖章
";
        let req = BatchExtractRequest {
            schema: trade_invoice_schema(),
            documents: vec![DocumentInput {
                doc_id: "doc-multi".to_string(),
                source_uri: "file:///multi/inv-1.md".to_string(),
                title: None,
                content: Some(doc_text.to_string()),
                pages: Vec::new(),
            }],
            options: BatchExtractOptions::default(),
        };

        let result = extract_batch(req).await?;
        let row = &result.rows[0];
        assert!(row.complete, "missing: {:?}", row.missing_required_fields);

        let inv = row.cells.get("doc_no").ok_or("missing doc_no")?;
        assert_eq!(
            inv.value,
            ExtractedValue::Text {
                value: "INV-MULTI-1".to_string()
            }
        );

        let buyer = row.cells.get("buyer").ok_or("missing buyer")?;
        assert_eq!(
            buyer.value,
            ExtractedValue::Text {
                value: "Zenith Corp".to_string()
            }
        );

        let date = row.cells.get("doc_date").ok_or("missing doc_date")?;
        assert_eq!(
            date.value,
            ExtractedValue::Date {
                iso_date: "2026-08-09".to_string(),
                raw: "２０２６年０８月０９日".to_string(),
            }
        );

        // "100 May" must NOT treat "M" in "May" as Million!
        let qty = row.cells.get("quantity").ok_or("missing quantity")?;
        assert_eq!(
            qty.value,
            ExtractedValue::Number {
                value: 100.0,
                raw: "100".to_string(),
            }
        );

        // Form-feed places Grand Total on page 2 line 1, with USD 1.25M -> 1,250,000.0
        let amt = row
            .cells
            .get("total_amount")
            .ok_or("missing total_amount")?;
        assert_eq!(amt.provenance.page_no, 2);
        assert_eq!(amt.provenance.line_no, 1);
        assert_eq!(
            amt.value,
            ExtractedValue::Currency {
                amount: 1_250_000.0,
                minor_units: 125_000_000,
                currency: "USD".to_string(),
                raw: "USD 1.25M".to_string(),
            }
        );

        let signed = row.cells.get("signed").ok_or("missing signed")?;
        assert_eq!(
            signed.value,
            ExtractedValue::Boolean {
                value: true,
                raw: "已签字盖章".to_string(),
            }
        );

        Ok(())
    }

    #[tokio::test]
    async fn rejects_duplicate_doc_ids_and_invalid_batch_inputs() {
        let schema = trade_invoice_schema();
        let dup_req = BatchExtractRequest {
            schema,
            documents: vec![
                DocumentInput {
                    doc_id: "same-id".to_string(),
                    source_uri: "file:///a.txt".to_string(),
                    title: None,
                    content: Some("Invoice No.: A".to_string()),
                    pages: Vec::new(),
                },
                DocumentInput {
                    doc_id: "same-id".to_string(),
                    source_uri: "file:///b.txt".to_string(),
                    title: None,
                    content: Some("Invoice No.: B".to_string()),
                    pages: Vec::new(),
                },
            ],
            options: BatchExtractOptions::default(),
        };

        let err = extract_batch(dup_req).await;
        assert!(matches!(err, Err(ExtractorError::InvalidInput(_))));
    }

    #[tokio::test]
    async fn normalizes_comma_numbers_all_currencies_slash_and_cjk_dates_with_cell_confidence_and_snippet()
    -> Result<(), Box<dyn std::error::Error>> {
        let docs = vec![
            DocumentInput {
                doc_id: "norm-usd".to_string(),
                source_uri: "fdb://space-1/file/inv-usd.pdf".to_string(),
                title: Some("USD Invoice".to_string()),
                content: Some(
                    "Invoice No.: INV-USD-1\nBuyer: Acme Corp\nTotal Amount: $1,250,000.50\nInvoice Date: 2026/05/08\nQuantity: 1,250,000.50\n"
                        .to_string(),
                ),
                pages: Vec::new(),
            },
            DocumentInput {
                doc_id: "norm-rmb".to_string(),
                source_uri: "fdb://space-1/file/pi-rmb.pdf".to_string(),
                title: Some("RMB PI".to_string()),
                content: Some(
                    "PI No.: PI-RMB-2\n买方：星辰贸易有限公司\n合同总金额：RMB 1,250,000.50\n签订日期：2026年5月8日\n"
                        .to_string(),
                ),
                pages: Vec::new(),
            },
            DocumentInput {
                doc_id: "norm-hkd-jpy".to_string(),
                source_uri: "fdb://space-1/file/quote-hk.pdf".to_string(),
                title: Some("HKD Quote".to_string()),
                content: Some(
                    "Invoice No.: QT-HK-3\nBuyer: Harbour Tech Ltd\nTotal Amount: HK$ 88,500.00\nInvoice Date: 2026/11/3\n"
                        .to_string(),
                ),
                pages: Vec::new(),
            },
            DocumentInput {
                doc_id: "norm-yen".to_string(),
                source_uri: "fdb://space-1/file/quote-cny.pdf".to_string(),
                title: Some("CNY Quote".to_string()),
                content: Some(
                    "发票编号：FP-2026-4\n买方：华南精密制造\n含税总金额：¥640,200.25\n开票日期：2026年12月01日\n"
                        .to_string(),
                ),
                pages: Vec::new(),
            },
        ];

        let res = extract_batch(BatchExtractRequest {
            schema: trade_invoice_schema(),
            documents: docs,
            options: BatchExtractOptions::default(),
        })
        .await?;

        assert_eq!(res.stats.complete_documents, 4);
        for row in &res.rows {
            assert!(row.complete);
            for cell in row.cells.values() {
                assert!((0.0..=1.0).contains(&cell.confidence));
                assert!((cell.confidence - cell.provenance.confidence).abs() < f64::EPSILON);
                assert_eq!(cell.provenance.source_uri, row.source_uri);
                assert!(cell.provenance.page_no >= 1);
                assert!(!cell.provenance.snippet.is_empty());
                assert_eq!(cell.provenance.snippet, cell.provenance.raw_snippet);
            }
        }

        let usd_amt = res.rows[0]
            .cells
            .get("total_amount")
            .ok_or("missing usd total_amount")?;
        assert_eq!(
            usd_amt.value,
            ExtractedValue::Currency {
                amount: 1_250_000.5,
                minor_units: 125_000_050,
                currency: "USD".to_string(),
                raw: "$1,250,000.50".to_string(),
            }
        );
        let usd_qty = res.rows[0]
            .cells
            .get("quantity")
            .ok_or("missing usd quantity")?;
        assert_eq!(
            usd_qty.value,
            ExtractedValue::Number {
                value: 1_250_000.5,
                raw: "1,250,000.50".to_string(),
            }
        );
        let usd_date = res.rows[0]
            .cells
            .get("doc_date")
            .ok_or("missing usd doc_date")?;
        assert_eq!(
            usd_date.value,
            ExtractedValue::Date {
                iso_date: "2026-05-08".to_string(),
                raw: "2026/05/08".to_string(),
            }
        );

        let rmb_amt = res.rows[1]
            .cells
            .get("total_amount")
            .ok_or("missing rmb total_amount")?;
        assert_eq!(
            rmb_amt.value,
            ExtractedValue::Currency {
                amount: 1_250_000.5,
                minor_units: 125_000_050,
                currency: "CNY".to_string(),
                raw: "RMB 1,250,000.50".to_string(),
            }
        );
        let rmb_date = res.rows[1]
            .cells
            .get("doc_date")
            .ok_or("missing rmb doc_date")?;
        assert_eq!(
            rmb_date.value,
            ExtractedValue::Date {
                iso_date: "2026-05-08".to_string(),
                raw: "2026年5月8日".to_string(),
            }
        );

        let hk_amt = res.rows[2]
            .cells
            .get("total_amount")
            .ok_or("missing hk total_amount")?;
        assert_eq!(
            hk_amt.value,
            ExtractedValue::Currency {
                amount: 88_500.0,
                minor_units: 8_850_000,
                currency: "HKD".to_string(),
                raw: "HK$ 88,500.00".to_string(),
            }
        );
        let hk_date = res.rows[2]
            .cells
            .get("doc_date")
            .ok_or("missing hk doc_date")?;
        assert_eq!(
            hk_date.value,
            ExtractedValue::Date {
                iso_date: "2026-11-03".to_string(),
                raw: "2026/11/3".to_string(),
            }
        );

        let cny_amt = res.rows[3]
            .cells
            .get("total_amount")
            .ok_or("missing cny total_amount")?;
        assert_eq!(
            cny_amt.value,
            ExtractedValue::Currency {
                amount: 640_200.25,
                minor_units: 64_020_025,
                currency: "CNY".to_string(),
                raw: "¥640,200.25".to_string(),
            }
        );
        Ok(())
    }
}
