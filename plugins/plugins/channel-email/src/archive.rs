//! Zero-Base64 streaming attachment SHA-256 CAS extractor and compliant email archive store.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};

use base64::Engine;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use crate::threading::{
    ParsedEmail, RawAttachmentPart, ThreadIndex, ThreadingError, TransferEncoding,
    decode_quoted_printable, parse_rfc5322,
};

/// Default maximum decoded attachment size (`25 MiB`).
pub const DEFAULT_MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;

/// Streaming read buffer size (`8 KiB`, multiple of 4 for clean Base64 streaming).
const STREAM_CHUNK_BYTES: usize = 8192;

/// Errors returned by attachment CAS extraction or archive storage.
#[derive(Debug, Error)]
pub enum ArchiveError {
    #[error("email parse error: {0}")]
    Parse(#[from] ThreadingError),

    #[error("attachment '{filename}' exceeds max size ({byte_len} > {max_bytes} bytes)")]
    AttachmentTooLarge {
        filename: String,
        byte_len: u64,
        max_bytes: u64,
    },

    #[error("invalid attachment encoding for '{filename}': {detail}")]
    InvalidAttachmentEncoding { filename: String, detail: String },

    #[error("archive I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("archive serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

/// Direction of an archived email.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EmailDirection {
    Inbound,
    Outbound,
}

/// Zero-Base64 CAS attachment metadata stored in the email archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentMetadata {
    pub filename: String,
    pub content_type: String,
    pub byte_len: u64,
    pub cas_sha256: String,
}

/// Archived email record persisted in memory and optionally as JSONL on disk.
///
/// Attachments are represented strictly by [`AttachmentMetadata`] (no Base64 payload blobs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchivedEmail {
    pub archive_id: String,
    pub message_id: String,
    pub thread_id: String,
    pub root_message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_message_id: Option<String>,
    pub direction: EmailDirection,
    pub from: String,
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    pub archived_at: DateTime<Utc>,
    pub body_text: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentMetadata>,
}

/// Query parameters for full-text search across the email archive.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ArchiveSearchQuery {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub sender: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// Configuration for [`EmailArchiveStore`].
#[derive(Debug, Clone)]
pub struct ArchiveConfig {
    pub max_attachment_bytes: u64,
    pub index_path: Option<PathBuf>,
    pub cas_dir: Option<PathBuf>,
}

impl Default for ArchiveConfig {
    fn default() -> Self {
        Self {
            max_attachment_bytes: DEFAULT_MAX_ATTACHMENT_BYTES,
            index_path: None,
            cas_dir: None,
        }
    }
}

/// Streaming zero-Base64 attachment extractor that hashes decoded binary bytes via SHA-256
/// (and optionally persists raw deduplicated CAS blobs on disk) without buffering the whole
/// attachment or retaining Base64 bloat.
pub fn extract_attachment_cas_stream<R: Read>(
    mut reader: R,
    filename: &str,
    content_type: &str,
    encoding: TransferEncoding,
    max_bytes: u64,
    cas_dir: Option<&Path>,
) -> Result<AttachmentMetadata, ArchiveError> {
    let mut hasher = Sha256::new();
    let mut total_decoded: u64 = 0;

    let mut temp_file_state = match cas_dir {
        Some(dir) => {
            fs::create_dir_all(dir)?;
            let tmp_path = dir.join(format!(".tmp-{}", Uuid::new_v4()));
            let file = File::create(&tmp_path)?;
            Some((tmp_path, file))
        }
        None => None,
    };

    let write_and_hash = |chunk: &[u8],
                          hasher: &mut Sha256,
                          total: &mut u64,
                          tmp: &mut Option<(PathBuf, File)>|
     -> Result<(), ArchiveError> {
        let next_total = total.saturating_add(chunk.len() as u64);
        if next_total > max_bytes {
            return Err(ArchiveError::AttachmentTooLarge {
                filename: filename.to_string(),
                byte_len: next_total,
                max_bytes,
            });
        }
        hasher.update(chunk);
        if let Some((_, file)) = tmp.as_mut() {
            file.write_all(chunk)?;
        }
        *total = next_total;
        Ok(())
    };

    let stream_result: Result<(), ArchiveError> = match encoding {
        TransferEncoding::Raw => {
            let mut buf = [0u8; STREAM_CHUNK_BYTES];
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                write_and_hash(
                    &buf[..n],
                    &mut hasher,
                    &mut total_decoded,
                    &mut temp_file_state,
                )?;
            }
            Ok(())
        }
        TransferEncoding::Base64 => {
            // Stream-filter whitespace into a 4-byte-aligned staging buffer and decode in bounded chunks.
            let mut raw_buf = [0u8; STREAM_CHUNK_BYTES];
            let mut b64_stage = Vec::with_capacity(STREAM_CHUNK_BYTES + 4);
            let mut decoded_buf = vec![0u8; (STREAM_CHUNK_BYTES / 4 + 2) * 3];

            loop {
                let n = reader.read(&mut raw_buf)?;
                if n == 0 {
                    break;
                }
                for &b in &raw_buf[..n] {
                    if !b.is_ascii_whitespace() {
                        b64_stage.push(b);
                    }
                }
                let aligned = (b64_stage.len() / 4) * 4;
                if aligned > 0 {
                    let needed = (aligned / 4) * 3;
                    if decoded_buf.len() < needed {
                        decoded_buf.resize(needed, 0);
                    }
                    let written = base64::engine::general_purpose::STANDARD
                        .decode_slice(&b64_stage[..aligned], &mut decoded_buf)
                        .map_err(|err| ArchiveError::InvalidAttachmentEncoding {
                            filename: filename.to_string(),
                            detail: err.to_string(),
                        })?;
                    write_and_hash(
                        &decoded_buf[..written],
                        &mut hasher,
                        &mut total_decoded,
                        &mut temp_file_state,
                    )?;
                    b64_stage.drain(..aligned);
                }
            }

            if !b64_stage.is_empty() {
                // Allow unpadded final quantum if valid, otherwise reject malformed Base64.
                let decoded_tail = base64::engine::general_purpose::STANDARD
                    .decode(&b64_stage)
                    .or_else(|_| {
                        base64::engine::general_purpose::STANDARD_NO_PAD.decode(&b64_stage)
                    })
                    .map_err(|err| ArchiveError::InvalidAttachmentEncoding {
                        filename: filename.to_string(),
                        detail: err.to_string(),
                    })?;
                write_and_hash(
                    &decoded_tail,
                    &mut hasher,
                    &mut total_decoded,
                    &mut temp_file_state,
                )?;
            }
            Ok(())
        }
        TransferEncoding::QuotedPrintable => {
            // Line-oriented streaming quoted-printable decode to preserve soft line breaks.
            let mut buf_reader = BufReader::new(reader);
            let mut line_buf = Vec::new();
            loop {
                line_buf.clear();
                let n = buf_reader.read_until(b'\n', &mut line_buf)?;
                if n == 0 {
                    break;
                }
                let decoded = decode_quoted_printable(&line_buf);
                write_and_hash(
                    &decoded,
                    &mut hasher,
                    &mut total_decoded,
                    &mut temp_file_state,
                )?;
            }
            Ok(())
        }
    };

    if let Err(err) = stream_result {
        if let Some((tmp_path, file)) = temp_file_state {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
        }
        return Err(err);
    }

    let cas_sha256 = hex::encode(hasher.finalize());

    if let (Some(dir), Some((tmp_path, mut file))) = (cas_dir, temp_file_state) {
        file.flush()?;
        drop(file);
        let shard = &cas_sha256[..2];
        let shard_dir = dir.join(shard);
        fs::create_dir_all(&shard_dir)?;
        let final_path = shard_dir.join(&cas_sha256);
        if final_path.exists() {
            let _ = fs::remove_file(&tmp_path);
        } else {
            fs::rename(&tmp_path, &final_path)?;
        }
    }

    Ok(AttachmentMetadata {
        filename: filename.to_string(),
        content_type: content_type.to_string(),
        byte_len: total_decoded,
        cas_sha256,
    })
}

/// Compliant in-memory + optional JSONL-backed email archive store.
#[derive(Debug)]
pub struct EmailArchiveStore {
    config: ArchiveConfig,
    thread_index: ThreadIndex,
    records: Vec<ArchivedEmail>,
    message_id_to_idx: HashMap<String, usize>,
}

impl EmailArchiveStore {
    /// Opens or initializes an [`EmailArchiveStore`], loading any existing JSONL records from disk.
    pub fn open(config: ArchiveConfig) -> Result<Self, ArchiveError> {
        let mut store = Self {
            config,
            thread_index: ThreadIndex::new(),
            records: Vec::new(),
            message_id_to_idx: HashMap::new(),
        };

        if let Some(ref path) = store.config.index_path
            && path.exists()
        {
            let file = File::open(path)?;
            let reader = BufReader::new(file);
            for line_res in reader.lines() {
                let line = line_res?;
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let rec: ArchivedEmail = serde_json::from_str(trimmed)?;
                store
                    .thread_index
                    .register_existing_link(&rec.message_id, &rec.root_message_id);
                let idx = store.records.len();
                store.message_id_to_idx.insert(rec.message_id.clone(), idx);
                store.records.push(rec);
            }
        }

        Ok(store)
    }

    /// Creates a pure in-memory archive store with default configuration.
    #[cfg(test)]
    #[must_use]
    pub fn in_memory(max_attachment_bytes: u64) -> Self {
        Self {
            config: ArchiveConfig {
                max_attachment_bytes,
                index_path: None,
                cas_dir: None,
            },
            thread_index: ThreadIndex::new(),
            records: Vec::new(),
            message_id_to_idx: HashMap::new(),
        }
    }

    /// Returns total archived email count.
    #[must_use]
    pub fn len(&self) -> usize {
        self.records.len()
    }

    /// Returns whether the archive is empty.
    #[cfg(test)]
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// Parses and archives a raw RFC 5322 email, resolving thread merges and streaming attachment CAS hashes.
    pub fn ingest_raw_rfc5322(
        &mut self,
        raw: &[u8],
        direction: EmailDirection,
    ) -> Result<ArchivedEmail, ArchiveError> {
        let parsed = parse_rfc5322(raw)?;
        self.ingest_parsed(&parsed, direction)
    }

    /// Archives an already-parsed RFC 5322 email.
    pub fn ingest_parsed(
        &mut self,
        parsed: &ParsedEmail,
        direction: EmailDirection,
    ) -> Result<ArchivedEmail, ArchiveError> {
        let message_id = parsed
            .message_id
            .clone()
            .unwrap_or_else(|| format!("generated-{}@channel-email.local", Uuid::new_v4()));

        if let Some(&existing_idx) = self.message_id_to_idx.get(&message_id)
            && let Some(existing) = self.records.get(existing_idx)
        {
            return Ok(existing.clone());
        }

        let attachments = self.extract_all_attachments(&parsed.raw_attachments)?;
        let resolution = self.thread_index.resolve_and_link(parsed);

        // If out-of-order emails caused previous thread IDs to merge into `resolution.thread_id`,
        // update those archived records so thread queries see the unified conversation.
        let mut needs_rewrite = false;
        if !resolution.merged_thread_ids.is_empty() {
            for rec in &mut self.records {
                if resolution.merged_thread_ids.contains(&rec.thread_id) {
                    rec.thread_id = resolution.thread_id.clone();
                    rec.root_message_id = resolution.root_message_id.clone();
                    needs_rewrite = true;
                }
            }
        }

        let archived = ArchivedEmail {
            archive_id: format!("arc-{}", Uuid::new_v4()),
            message_id: message_id.clone(),
            thread_id: resolution.thread_id,
            root_message_id: resolution.root_message_id,
            parent_message_id: resolution.parent_message_id,
            direction,
            from: parsed.from.clone(),
            to: parsed.to.clone(),
            cc: parsed.cc.clone(),
            subject: parsed.subject.clone(),
            date: parsed.date.clone(),
            archived_at: Utc::now(),
            body_text: parsed.text_body.clone(),
            attachments,
        };

        let idx = self.records.len();
        self.message_id_to_idx.insert(message_id, idx);
        self.records.push(archived.clone());

        if needs_rewrite {
            self.rewrite_index_file()?;
        } else {
            self.append_index_file(&archived)?;
        }

        Ok(archived)
    }

    /// Returns all archived emails belonging to `thread_id`, ordered chronologically.
    #[must_use]
    pub fn list_thread(&self, thread_id: &str) -> Vec<ArchivedEmail> {
        self.records
            .iter()
            .filter(|rec| rec.thread_id == thread_id)
            .cloned()
            .collect()
    }

    /// Full-text search over subject, sender, recipients, body text, thread ID, and attachment names.
    #[must_use]
    pub fn search(&self, query: &ArchiveSearchQuery) -> Vec<ArchivedEmail> {
        let limit = query.limit.unwrap_or(20).clamp(1, 200);
        let thread_filter = query
            .thread_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let sender_filter = query
            .sender
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let subject_filter = query
            .subject
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let tokens: Vec<String> = query
            .query
            .as_deref()
            .map(|q| {
                q.split_whitespace()
                    .map(str::to_ascii_lowercase)
                    .filter(|t| !t.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let mut scored: Vec<(u32, usize, &ArchivedEmail)> = Vec::new();

        for (idx, rec) in self.records.iter().enumerate() {
            if let Some(tid) = thread_filter
                && rec.thread_id != tid
            {
                continue;
            }
            if let Some(ref sender) = sender_filter
                && !rec.from.to_ascii_lowercase().contains(sender)
            {
                continue;
            }
            if let Some(ref subj) = subject_filter
                && !rec.subject.to_ascii_lowercase().contains(subj)
            {
                continue;
            }

            let mut score: u32 = 1;
            if !tokens.is_empty() {
                let subj_lc = rec.subject.to_ascii_lowercase();
                let from_lc = rec.from.to_ascii_lowercase();
                let to_lc = rec.to.join(" ").to_ascii_lowercase();
                let body_lc = rec.body_text.to_ascii_lowercase();
                let tid_lc = rec.thread_id.to_ascii_lowercase();
                let mid_lc = rec.message_id.to_ascii_lowercase();
                let att_lc = rec
                    .attachments
                    .iter()
                    .map(|a| format!("{} {}", a.filename, a.cas_sha256))
                    .collect::<Vec<_>>()
                    .join(" ")
                    .to_ascii_lowercase();

                let mut matched_all = true;
                for tok in &tokens {
                    let mut token_score = 0u32;
                    if subj_lc.contains(tok) {
                        token_score += 5;
                    }
                    if from_lc.contains(tok) || to_lc.contains(tok) {
                        token_score += 4;
                    }
                    if tid_lc.contains(tok) || mid_lc.contains(tok) {
                        token_score += 4;
                    }
                    if body_lc.contains(tok) {
                        token_score += 2;
                    }
                    if att_lc.contains(tok) {
                        token_score += 2;
                    }
                    if token_score == 0 {
                        matched_all = false;
                        break;
                    }
                    score = score.saturating_add(token_score);
                }

                if !matched_all {
                    continue;
                }
            }

            scored.push((score, idx, rec));
        }

        // Highest relevance first; break ties with newest insertion index first.
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        scored
            .into_iter()
            .take(limit)
            .map(|(_, _, rec)| rec.clone())
            .collect()
    }

    fn extract_all_attachments(
        &self,
        raw_parts: &[RawAttachmentPart],
    ) -> Result<Vec<AttachmentMetadata>, ArchiveError> {
        let mut metadata = Vec::with_capacity(raw_parts.len());
        for part in raw_parts {
            let meta = extract_attachment_cas_stream(
                part.raw_payload.as_slice(),
                &part.filename,
                &part.content_type,
                part.transfer_encoding,
                self.config.max_attachment_bytes,
                self.config.cas_dir.as_deref(),
            )?;
            metadata.push(meta);
        }
        Ok(metadata)
    }

    fn append_index_file(&self, record: &ArchivedEmail) -> Result<(), ArchiveError> {
        let Some(ref path) = self.config.index_path else {
            return Ok(());
        };
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(path)?;
        let line = serde_json::to_string(record)?;
        writeln!(file, "{line}")?;
        Ok(())
    }

    fn rewrite_index_file(&self) -> Result<(), ArchiveError> {
        let Some(ref path) = self.config.index_path else {
            return Ok(());
        };
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        let tmp_path = path.with_extension("jsonl.tmp");
        {
            let mut file = File::create(&tmp_path)?;
            for rec in &self.records {
                let line = serde_json::to_string(rec)?;
                writeln!(file, "{line}")?;
            }
            file.flush()?;
        }
        fs::rename(&tmp_path, path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_base64_attachment_to_sha256_cas_without_base64_bloat()
    -> Result<(), Box<dyn std::error::Error>> {
        let payload_bytes = b"PDF-BINARY-CONTENT-0123456789-STREAMING-CAS-TEST";
        let expected_sha = hex::encode(Sha256::digest(payload_bytes));
        let b64 = base64::engine::general_purpose::STANDARD.encode(payload_bytes);
        // Wrap Base64 across multiple CRLF lines as real MIME does.
        let wrapped_b64 = format!("{}\r\n{}", &b64[..16], &b64[16..]);

        let cas_root = std::env::temp_dir().join(format!("fdbase-email-cas-{}", Uuid::new_v4()));
        let index_path = cas_root.join("archive.jsonl");

        let raw_email = format!(
            concat!(
                "From: sender@example.com\r\n",
                "To: inbox@example.com\r\n",
                "Subject: Invoice Q4\r\n",
                "Message-ID: <inv-1@example.com>\r\n",
                "Content-Type: multipart/mixed; boundary=\"mix1\"\r\n",
                "\r\n",
                "--mix1\r\n",
                "Content-Type: text/plain\r\n",
                "\r\n",
                "Please find invoice attached.\r\n",
                "--mix1\r\n",
                "Content-Type: application/pdf\r\n",
                "Content-Disposition: attachment; filename=\"invoice.pdf\"\r\n",
                "Content-Transfer-Encoding: base64\r\n",
                "\r\n",
                "{wrapped_b64}\r\n",
                "--mix1--\r\n"
            ),
            wrapped_b64 = wrapped_b64
        );

        let mut store = EmailArchiveStore::open(ArchiveConfig {
            max_attachment_bytes: 1024,
            index_path: Some(index_path.clone()),
            cas_dir: Some(cas_root.join("blobs")),
        })?;

        let archived = store.ingest_raw_rfc5322(raw_email.as_bytes(), EmailDirection::Inbound)?;
        assert_eq!(archived.attachments.len(), 1);
        let att = &archived.attachments[0];
        assert_eq!(att.filename, "invoice.pdf");
        assert_eq!(att.content_type, "application/pdf");
        assert_eq!(att.byte_len, payload_bytes.len() as u64);
        assert_eq!(att.cas_sha256, expected_sha);

        // Verify archived JSON contains zero Base64 payload bloat.
        let serialized = serde_json::to_string(&archived)?;
        assert!(!serialized.contains(&b64));

        // Verify raw CAS blob exists on disk with exact decoded binary bytes.
        let blob_path = cas_root
            .join("blobs")
            .join(&expected_sha[..2])
            .join(&expected_sha);
        let on_disk = fs::read(&blob_path)?;
        assert_eq!(on_disk, payload_bytes);

        // Reopen store from JSONL index and verify search works across reload.
        let reopened = EmailArchiveStore::open(ArchiveConfig {
            max_attachment_bytes: 1024,
            index_path: Some(index_path),
            cas_dir: None,
        })?;
        let hits = reopened.search(&ArchiveSearchQuery {
            query: Some("invoice.pdf".to_string()),
            ..Default::default()
        });
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].message_id, "inv-1@example.com");

        let _ = fs::remove_dir_all(&cas_root);
        Ok(())
    }

    #[test]
    fn rejects_oversized_attachment_cleanly() -> Result<(), Box<dyn std::error::Error>> {
        let oversized = vec![b'X'; 2048];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&oversized);
        let raw_email = format!(
            concat!(
                "From: sender@example.com\r\n",
                "Subject: Big File\r\n",
                "Message-ID: <big-1@example.com>\r\n",
                "Content-Type: multipart/mixed; boundary=\"b\"\r\n",
                "\r\n",
                "--b\r\n",
                "Content-Type: application/octet-stream\r\n",
                "Content-Disposition: attachment; filename=\"huge.bin\"\r\n",
                "Content-Transfer-Encoding: base64\r\n",
                "\r\n",
                "{b64}\r\n",
                "--b--\r\n"
            ),
            b64 = b64
        );

        let mut store = EmailArchiveStore::in_memory(512);
        let err = store
            .ingest_raw_rfc5322(raw_email.as_bytes(), EmailDirection::Inbound)
            .err()
            .ok_or("expected oversized attachment to be rejected")?;
        assert!(matches!(
            err,
            ArchiveError::AttachmentTooLarge { max_bytes: 512, .. }
        ));
        assert!(store.is_empty());
        Ok(())
    }

    #[test]
    fn searches_by_subject_sender_body_and_thread_id() -> Result<(), Box<dyn std::error::Error>> {
        let mut store = EmailArchiveStore::in_memory(DEFAULT_MAX_ATTACHMENT_BYTES);
        let m1 = store.ingest_raw_rfc5322(
            b"From: alice@acme.io\r\nTo: team@acme.io\r\nSubject: Release v0.6\r\nMessage-ID: <rel-1@acme.io>\r\n\r\nChecklist is ready for review.",
            EmailDirection::Inbound,
        )?;
        let m2 = store.ingest_raw_rfc5322(
            b"From: bob@acme.io\r\nTo: alice@acme.io\r\nSubject: Re: Release v0.6\r\nMessage-ID: <rel-2@acme.io>\r\nIn-Reply-To: <rel-1@acme.io>\r\n\r\nShipped after canary check.",
            EmailDirection::Outbound,
        )?;
        let _m3 = store.ingest_raw_rfc5322(
            b"From: hr@acme.io\r\nTo: all@acme.io\r\nSubject: Holiday Schedule\r\nMessage-ID: <hr-1@acme.io>\r\n\r\nOffice closed Friday.",
            EmailDirection::Inbound,
        )?;

        assert_eq!(m1.thread_id, m2.thread_id);
        assert_eq!(store.list_thread(&m1.thread_id).len(), 2);

        let by_body = store.search(&ArchiveSearchQuery {
            query: Some("canary".to_string()),
            ..Default::default()
        });
        assert_eq!(by_body.len(), 1);
        assert_eq!(by_body[0].message_id, "rel-2@acme.io");

        let by_sender = store.search(&ArchiveSearchQuery {
            sender: Some("alice@acme.io".to_string()),
            ..Default::default()
        });
        assert_eq!(by_sender.len(), 1);
        assert_eq!(by_sender[0].message_id, "rel-1@acme.io");

        let by_thread = store.search(&ArchiveSearchQuery {
            thread_id: Some(m1.thread_id.clone()),
            ..Default::default()
        });
        assert_eq!(by_thread.len(), 2);

        Ok(())
    }
}
