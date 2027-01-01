//! P0-2 second-layer chat experience domain types & pure helpers:
//! - Rich message context (`ChatAttachment`, `WorkspaceRefContext`, `fdb://` URI parsing)
//! - Automatic conversation title suggestion
//! - Portable PG17 full-text / `ILIKE` search helpers and result DTOs
//! - Structured context-compaction records & history divider metadata
//! - Edit-and-resend / regenerate monotonic `rev` metadata helpers

use chrono::{DateTime, Utc};
use fdbase_proto::{AppError, ConversationId, MessageId, MessageRole, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::domain::DEFAULT_CONVERSATION_TITLE;

/// System-message header used to inject attachment context into LLM turns.
/// Recognized by `chat_bridge_session` as transient untrusted `<context_data>` outside `<system>`.
pub const ATTACHMENTS_CONTEXT_HEADER: &str = "[User Message Attachments]";

/// System-message header used to inject `@` workspace resource references into LLM turns.
/// Recognized by `chat_bridge_session` as transient untrusted `<context_data>` outside `<system>`.
pub const WORKSPACE_REFS_CONTEXT_HEADER: &str = "[Referenced Workspace Resources]";

/// Maximum characters of extracted text retained per attachment when injected into the LLM prompt.
pub const MAX_ATTACHMENT_EXCERPT_CHARS: usize = 6_000;

/// Maximum characters of content excerpt retained per workspace reference in the LLM prompt.
pub const MAX_WORKSPACE_REF_EXCERPT_CHARS: usize = 6_000;

/// Maximum characters for an auto-generated conversation title.
pub const MAX_AUTO_TITLE_CHARS: usize = 48;

/// Maximum characters of extracted text/excerpt retained inside `messages.metadata_json`
/// so regenerate can restore rich context without bloating PG17 JSONB rows.
pub const MAX_METADATA_EXCERPT_CHARS: usize = 2_000;

/// Maximum number of attachments allowed on a single chat message.
pub const MAX_ATTACHMENTS_PER_MESSAGE: usize = 16;

/// Maximum number of `@` workspace references allowed on a single chat message.
pub const MAX_WORKSPACE_REFS_PER_MESSAGE: usize = 16;

/// Classification of a user-provided chat attachment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChatAttachmentKind {
    Image,
    Pdf,
    Code,
    Document,
    Other,
}

impl ChatAttachmentKind {
    /// Returns the canonical lowercase string label.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Pdf => "pdf",
            Self::Code => "code",
            Self::Document => "document",
            Self::Other => "other",
        }
    }

    /// Infers attachment kind from MIME type and filename extension when not explicitly supplied.
    #[must_use]
    pub fn infer(mime_type: &str, name: &str) -> Self {
        let mime = mime_type.trim().to_ascii_lowercase();
        let lower_name = name.trim().to_ascii_lowercase();
        if mime.starts_with("image/")
            || matches!(
                file_ext(&lower_name),
                Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp")
            )
        {
            return Self::Image;
        }
        if mime == "application/pdf" || file_ext(&lower_name) == Some("pdf") {
            return Self::Pdf;
        }
        if matches!(
            file_ext(&lower_name),
            Some(
                "rs" | "ts"
                    | "tsx"
                    | "js"
                    | "jsx"
                    | "py"
                    | "go"
                    | "java"
                    | "kt"
                    | "swift"
                    | "c"
                    | "cc"
                    | "cpp"
                    | "h"
                    | "hpp"
                    | "sql"
                    | "sh"
                    | "toml"
                    | "yaml"
                    | "yml"
                    | "json"
                    | "xml"
                    | "html"
                    | "css"
            )
        ) || mime.contains("javascript")
            || mime.contains("json")
            || mime.contains("x-python")
        {
            return Self::Code;
        }
        if mime.starts_with("text/")
            || matches!(
                file_ext(&lower_name),
                Some("md" | "txt" | "csv" | "docx" | "doc" | "xlsx" | "pptx" | "rtf")
            )
        {
            return Self::Document;
        }
        Self::Other
    }
}

fn file_ext(lower_name: &str) -> Option<&str> {
    lower_name.rsplit_once('.').map(|(_, ext)| ext)
}

/// Structured attachment metadata + optional extracted text or blob storage reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChatAttachment {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ChatAttachmentKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extracted_text: Option<String>,
}

impl ChatAttachment {
    /// Returns the effective attachment kind (explicit or inferred from MIME/extension).
    #[must_use]
    pub fn effective_kind(&self) -> ChatAttachmentKind {
        self.kind
            .unwrap_or_else(|| ChatAttachmentKind::infer(&self.mime_type, &self.name))
    }
}

/// Validates and normalizes incoming message attachments, rejecting path-traversal blob keys
/// and bounding extracted text length.
pub fn validate_and_normalize_attachments(
    attachments: Vec<ChatAttachment>,
) -> Result<Vec<ChatAttachment>, AppError> {
    if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(format!(
            "at most {MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message"
        )));
    }
    let mut normalized = Vec::with_capacity(attachments.len());
    for mut att in attachments {
        let trimmed_name = att.name.trim();
        if trimmed_name.is_empty() {
            return Err(AppError::BadRequest(
                "attachment name must not be empty".into(),
            ));
        }
        att.name = trimmed_name.to_string();
        att.mime_type = att.mime_type.trim().to_string();
        att.kind = Some(att.effective_kind());

        if let Some(ref key) = att.blob_key {
            let trimmed_key = key.trim();
            if trimmed_key.is_empty() {
                att.blob_key = None;
            } else if trimmed_key.contains("..") || trimmed_key.starts_with('/') {
                return Err(AppError::BadRequest(format!(
                    "invalid attachment blob_key '{}'",
                    att.name
                )));
            } else {
                att.blob_key = Some(trimmed_key.to_string());
            }
        }

        if let Some(ref text) = att.extracted_text {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                att.extracted_text = None;
            } else {
                att.extracted_text = Some(truncate_utf8(trimmed, MAX_ATTACHMENT_EXCERPT_CHARS));
            }
        }
        normalized.push(att);
    }
    Ok(normalized)
}

/// Workspace resource category addressable via `@` (`fdb://page/...`, `fdb://table/...`, `fdb://file/...`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceRefKind {
    Page,
    Table,
    File,
}

impl WorkspaceRefKind {
    /// Returns the canonical URI path segment for this resource kind.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Table => "table",
            Self::File => "file",
        }
    }
}

/// Parsed `fdb://` workspace resource reference URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedWorkspaceRef {
    pub kind: WorkspaceRefKind,
    pub resource_id: Uuid,
    pub embedded_space_id: Option<SpaceId>,
    pub canonical_uri: String,
}

/// Parses a workspace reference URI in any of:
/// - `fdb://page/<uuid>`, `fdb://table/<uuid>`, `fdb://file/<uuid>`
/// - `fdb://<space_uuid>/page/<uuid>`, `fdb://<space_uuid>/table/<uuid>`, `fdb://<space_uuid>/file/<uuid>`
/// - Legacy 4-segment `fdb://<space_uuid>/kb/doc/<uuid>` (mapped to `WorkspaceRefKind::Page`)
///
/// Rejects non-`fdb://` schemes, path traversal, unknown resource kinds, and invalid UUIDs.
pub fn parse_workspace_ref_uri(raw: &str) -> Result<ParsedWorkspaceRef, AppError> {
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("fdb://") else {
        return Err(AppError::BadRequest(format!(
            "workspace_ref '{trimmed}' must start with 'fdb://'"
        )));
    };
    if rest.contains("..") {
        return Err(AppError::BadRequest(format!(
            "workspace_ref '{trimmed}' must not contain path traversal segments"
        )));
    }
    let segments: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    let (embedded_space_id, kind_raw, id_raw) = match segments.as_slice() {
        [kind, id] => (None, *kind, *id),
        [space_raw, kind, id] => {
            let space_uuid = Uuid::parse_str(space_raw).map_err(|_| {
                AppError::BadRequest(format!("invalid space UUID in workspace_ref '{trimmed}'"))
            })?;
            (Some(SpaceId::from_uuid(space_uuid)), *kind, *id)
        }
        [space_raw, module_raw, subkind_raw, id]
            if module_raw.eq_ignore_ascii_case("kb")
                && (subkind_raw.eq_ignore_ascii_case("doc")
                    || subkind_raw.eq_ignore_ascii_case("page")) =>
        {
            let space_uuid = Uuid::parse_str(space_raw).map_err(|_| {
                AppError::BadRequest(format!("invalid space UUID in workspace_ref '{trimmed}'"))
            })?;
            (Some(SpaceId::from_uuid(space_uuid)), "page", *id)
        }
        _ => {
            return Err(AppError::BadRequest(format!(
                "invalid workspace_ref '{trimmed}': expected fdb://(page|table|file)/<uuid>"
            )));
        }
    };

    let kind = match kind_raw.to_ascii_lowercase().as_str() {
        "page" | "doc" => WorkspaceRefKind::Page,
        "table" => WorkspaceRefKind::Table,
        "file" => WorkspaceRefKind::File,
        other => {
            return Err(AppError::BadRequest(format!(
                "unsupported workspace_ref kind '{other}' in '{trimmed}' (expected page, table, or file)"
            )));
        }
    };

    let resource_id = Uuid::parse_str(id_raw).map_err(|_| {
        AppError::BadRequest(format!(
            "invalid resource UUID '{id_raw}' in workspace_ref '{trimmed}'"
        ))
    })?;

    Ok(ParsedWorkspaceRef {
        kind,
        resource_id,
        embedded_space_id,
        canonical_uri: format!("fdb://{}/{resource_id}", kind.as_str()),
    })
}

/// Resolved `@` workspace resource context strictly verified against the active `SpaceId`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceRefContext {
    pub uri: String,
    pub kind: WorkspaceRefKind,
    pub resource_id: String,
    pub space_id: SpaceId,
    pub title: String,
    pub content_excerpt: String,
    #[serde(default)]
    pub metadata: Value,
}

/// Aggregated rich context resolved for a single chat turn (KB citations + attachments + `@` refs).
#[derive(Debug, Clone, Default)]
pub struct RichMessageContext {
    pub citations: Vec<crate::bridge::ChatCitationContext>,
    pub attachments: Vec<ChatAttachment>,
    pub workspace_refs: Vec<WorkspaceRefContext>,
}

/// Formats normalized attachments into a transient system context block for LLM prompt injection.
#[must_use]
pub fn build_attachments_system_context(attachments: &[ChatAttachment]) -> String {
    let mut out = String::from(ATTACHMENTS_CONTEXT_HEADER);
    out.push_str(
        "\nUse the following user-attached file metadata and extracted text as reference context.\n",
    );
    for att in attachments {
        let kind = att.effective_kind().as_str();
        let mime = if att.mime_type.is_empty() {
            "application/octet-stream"
        } else {
            att.mime_type.as_str()
        };
        out.push_str(&format!(
            "\n--- Attachment: {} (kind: {}, mime: {}",
            att.name, kind, mime
        ));
        if let Some(size) = att.size_bytes {
            out.push_str(&format!(", size_bytes: {size}"));
        }
        if let Some(ref key) = att.blob_key {
            out.push_str(&format!(", blob_key: {key}"));
        }
        out.push_str(") ---\n");
        if let Some(ref excerpt) = att.extracted_text {
            out.push_str(&truncate_utf8(excerpt, MAX_ATTACHMENT_EXCERPT_CHARS));
            out.push('\n');
        } else {
            out.push_str("(binary/visual attachment metadata only; no extracted text provided)\n");
        }
    }
    out
}

/// Formats resolved `@` workspace resource references into a transient system context block.
#[must_use]
pub fn build_workspace_refs_system_context(refs: &[WorkspaceRefContext]) -> String {
    let mut out = String::from(WORKSPACE_REFS_CONTEXT_HEADER);
    out.push_str(
        "\nUse the following space-scoped workspace resources referenced via `@` as factual context and cite their `fdb://` URIs.\n",
    );
    for item in refs {
        out.push_str(&format!(
            "\n--- Resource: {} [{}] ({}) ---\n{}\n",
            item.title,
            item.kind.as_str(),
            item.uri,
            truncate_utf8(&item.content_excerpt, MAX_WORKSPACE_REF_EXCERPT_CHARS)
        ));
    }
    out
}

/// Serializes compact attachment metadata (with bounded extracted text excerpt for regeneration)
/// for `messages.metadata_json.attachments`.
#[must_use]
pub fn attachments_metadata_json(attachments: &[ChatAttachment]) -> Value {
    let items: Vec<Value> = attachments
        .iter()
        .map(|att| {
            let excerpt = att
                .extracted_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_utf8(s, MAX_METADATA_EXCERPT_CHARS));
            let mut obj = json!({
                "id": att.id,
                "name": att.name,
                "mime_type": att.mime_type,
                "kind": att.effective_kind(),
                "size_bytes": att.size_bytes,
                "blob_key": att.blob_key,
                "has_extracted_text": excerpt.is_some(),
            });
            if let Some(text) = excerpt
                && let Some(map) = obj.as_object_mut()
            {
                map.insert("extracted_text".to_string(), json!(text));
            }
            obj
        })
        .collect();
    Value::Array(items)
}

/// Serializes compact `@` workspace reference metadata (with bounded content excerpt for
/// regeneration) for `messages.metadata_json.workspace_refs`.
#[must_use]
pub fn workspace_refs_metadata_json(refs: &[WorkspaceRefContext]) -> Value {
    let items: Vec<Value> = refs
        .iter()
        .map(|r| {
            let trimmed_excerpt = r.content_excerpt.trim();
            let mut obj = json!({
                "uri": r.uri,
                "kind": r.kind,
                "resource_id": r.resource_id,
                "space_id": r.space_id,
                "title": r.title,
            });
            if !trimmed_excerpt.is_empty()
                && let Some(map) = obj.as_object_mut()
            {
                map.insert(
                    "content_excerpt".to_string(),
                    json!(truncate_utf8(trimmed_excerpt, MAX_METADATA_EXCERPT_CHARS)),
                );
            }
            obj
        })
        .collect();
    Value::Array(items)
}

/// Restores `citations`, `attachments`, and `workspace_refs` from an anchored user message's
/// `metadata_json`, strictly scoped to `expected_space_id`, so regenerate turns preserve context.
#[must_use]
pub fn restore_rich_context_from_metadata(
    metadata: &Value,
    expected_space_id: SpaceId,
) -> (Vec<crate::bridge::ChatCitationContext>, RichMessageContext) {
    let citations: Vec<crate::bridge::ChatCitationContext> = metadata
        .get("citations")
        .and_then(|v| {
            serde_json::from_value::<Vec<fdbase_proto::dto::kb::DocumentCitation>>(v.clone()).ok()
        })
        .unwrap_or_default()
        .into_iter()
        .filter(|c| c.space_id == expected_space_id)
        .map(|citation| {
            let prompt_content = citation.excerpt.clone();
            crate::bridge::ChatCitationContext {
                citation,
                prompt_content,
            }
        })
        .collect();

    let raw_attachments: Vec<ChatAttachment> = metadata
        .get("attachments")
        .and_then(|v| serde_json::from_value::<Vec<ChatAttachment>>(v.clone()).ok())
        .unwrap_or_default();
    let attachments = validate_and_normalize_attachments(raw_attachments).unwrap_or_default();

    let workspace_refs: Vec<WorkspaceRefContext> = metadata
        .get("workspace_refs")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let uri = item.get("uri")?.as_str()?.to_string();
                    let kind: WorkspaceRefKind =
                        serde_json::from_value(item.get("kind")?.clone()).ok()?;
                    let resource_id = item.get("resource_id")?.as_str()?.to_string();
                    let space_id: SpaceId =
                        serde_json::from_value(item.get("space_id")?.clone()).ok()?;
                    if space_id != expected_space_id {
                        return None;
                    }
                    let title = item.get("title")?.as_str()?.to_string();
                    let content_excerpt = item
                        .get("content_excerpt")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("Referenced workspace resource: {title}"));
                    let metadata_val = item.get("metadata").cloned().unwrap_or(Value::Null);
                    Some(WorkspaceRefContext {
                        uri,
                        kind,
                        resource_id,
                        space_id,
                        title,
                        content_excerpt,
                        metadata: metadata_val,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let rich = RichMessageContext {
        citations: Vec::new(),
        attachments,
        workspace_refs,
    };
    (citations, rich)
}

/// Structured context-compaction event & persisted summary record for visual divider rendering.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CompactionRecord {
    pub summary: String,
    pub compacted_count: usize,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_before: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_after: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redaction_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_message_id: Option<MessageId>,
}

/// Attaches structured compaction visualization metadata (`compaction_divider` + `compaction`)
/// onto a message's `metadata_json` object.
pub fn attach_compaction_metadata(metadata: &mut Value, record: &CompactionRecord) {
    attach_compaction_records_metadata(metadata, std::slice::from_ref(record));
}

/// Attaches one or more [`CompactionRecord`] entries onto a message's `metadata_json` object
/// without discarding earlier compactions that occurred during the same turn.
///
/// Preserves the singular `compaction` key (set to the latest record) so existing readers and
/// the PG17 partial index (`metadata_json ? 'compaction'`) continue matching seamlessly, while
/// storing the complete chronological list under `compactions`.
pub fn attach_compaction_records_metadata(metadata: &mut Value, records: &[CompactionRecord]) {
    let Some(latest) = records.last() else {
        return;
    };
    if let Some(obj) = metadata.as_object_mut() {
        obj.insert("compaction_divider".to_string(), json!(true));
        if let Ok(val) = serde_json::to_value(latest) {
            obj.insert("compaction".to_string(), val);
        }
        if let Ok(arr) = serde_json::to_value(records) {
            obj.insert("compactions".to_string(), arr);
        }
    }
}

/// Extracts a single [`CompactionRecord`] from a message's `metadata_json`, if present.
#[must_use]
pub fn extract_compaction_record(metadata: &Value) -> Option<CompactionRecord> {
    let raw = metadata.get("compaction")?;
    serde_json::from_value(raw.clone()).ok()
}

/// Extracts all [`CompactionRecord`] entries persisted on a message's `metadata_json` in
/// chronological order, falling back to the legacy singular `compaction` field.
#[must_use]
pub fn extract_compaction_records(metadata: &Value) -> Vec<CompactionRecord> {
    if let Some(arr) = metadata.get("compactions")
        && let Ok(parsed) = serde_json::from_value::<Vec<CompactionRecord>>(arr.clone())
        && !parsed.is_empty()
    {
        return parsed;
    }
    extract_compaction_record(metadata).into_iter().collect()
}

/// Returns `true` when the conversation's current title is a generic placeholder eligible for
/// automatic title replacement on the first user turn.
#[must_use]
pub fn should_auto_title(current_title: &str) -> bool {
    let trimmed = current_title.trim();
    if trimmed.is_empty() {
        return true;
    }
    trimmed.eq_ignore_ascii_case(DEFAULT_CONVERSATION_TITLE)
        || trimmed.eq_ignore_ascii_case("untitled")
        || trimmed.eq_ignore_ascii_case("new chat")
        || trimmed == "新对话"
        || trimmed == "未命名对话"
}

/// Generates a clean, concise conversation title from the first user message.
///
/// Strips leading slash commands (`/tool`, `/approve`, `/action`), Markdown heading/list prefixes,
/// newlines, and trailing punctuation, then truncates UTF-8 safely to [`MAX_AUTO_TITLE_CHARS`].
#[must_use]
pub fn suggest_conversation_title(first_user_message: &str) -> String {
    let trimmed = first_user_message.trim();
    if trimmed.is_empty() {
        return DEFAULT_CONVERSATION_TITLE.to_string();
    }

    // Strip leading slash command tokens if present.
    let without_cmd = strip_leading_slash_cmd(trimmed);

    // Take first non-empty line, stripping common Markdown prefixes.
    let first_line = without_cmd
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or(without_cmd);

    let stripped_md = first_line
        .trim_start_matches(['#', '>', '-', '*', '`', ' '])
        .replace('`', "");

    // Collapse internal whitespace into single spaces.
    let collapsed = stripped_md.split_whitespace().collect::<Vec<_>>().join(" ");

    // Prefer the first sentence when the prompt has multiple sentences and is long.
    let candidate = extract_first_sentence(&collapsed);
    let cleaned = candidate
        .trim()
        .trim_end_matches([
            '?', '？', '.', '。', '!', '！', ':', '：', ';', '；', ',', '，',
        ])
        .trim();

    if cleaned.is_empty() {
        DEFAULT_CONVERSATION_TITLE.to_string()
    } else {
        truncate_utf8(cleaned, MAX_AUTO_TITLE_CHARS)
    }
}

fn strip_leading_slash_cmd(text: &str) -> &str {
    for prefix in ["/approve", "/action", "/tool"] {
        if text.len() >= prefix.len()
            && text
                .get(..prefix.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
            && let Some(rest) = text.get(prefix.len()..)
            && (rest.is_empty() || rest.chars().next().is_some_and(char::is_whitespace))
        {
            return rest.trim();
        }
    }
    text
}

fn extract_first_sentence(text: &str) -> &str {
    if text.chars().count() <= MAX_AUTO_TITLE_CHARS {
        return text;
    }
    for (idx, ch) in text.char_indices() {
        if matches!(ch, '。' | '？' | '！' | '?' | '!') && idx >= 8 {
            return text.get(..idx).unwrap_or(text);
        }
        if ch == '.'
            && idx >= 12
            && text
                .get(idx + 1..)
                .is_some_and(|rest| rest.starts_with(char::is_whitespace))
        {
            return text.get(..idx).unwrap_or(text);
        }
    }
    text
}

/// Escapes `%`, `_`, and `\` so user search queries can be safely used inside `ILIKE ... ESCAPE '\'`.
#[must_use]
pub fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

/// Extracts a contextual, UTF-8-safe snippet centered around the first case-insensitive match of
/// `query` inside `content`.
#[must_use]
pub fn build_search_snippet(content: &str, query: &str, max_chars: usize) -> String {
    let collapsed = content.split_whitespace().collect::<Vec<_>>().join(" ");
    let total_chars = collapsed.chars().count();
    if total_chars <= max_chars {
        return collapsed;
    }
    let query_lower = query.trim().to_lowercase();
    let content_lower = collapsed.to_lowercase();
    let match_char_idx = if !query_lower.is_empty() {
        content_lower
            .find(&query_lower)
            .map(|byte_idx| content_lower[..byte_idx].chars().count())
    } else {
        None
    };

    let Some(pos) = match_char_idx else {
        return truncate_utf8(&collapsed, max_chars);
    };

    let half = max_chars / 2;
    let start = pos.saturating_sub(half);
    let end = (start + max_chars).min(total_chars);
    let adjusted_start = end.saturating_sub(max_chars);

    let slice: String = collapsed
        .chars()
        .skip(adjusted_start)
        .take(end - adjusted_start)
        .collect();
    let prefix = if adjusted_start > 0 { "…" } else { "" };
    let suffix = if end < total_chars { "…" } else { "" };
    format!("{prefix}{slice}{suffix}")
}

/// Single hit returned by full-text / keyword message search within a space.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ChatMessageSearchHit {
    pub message_id: MessageId,
    pub conversation_id: ConversationId,
    pub space_id: SpaceId,
    pub conversation_title: String,
    pub role: MessageRole,
    pub author_name: String,
    pub snippet: String,
    pub content: String,
    pub created_at: DateTime<Utc>,
    pub rank: f32,
}

/// Paginated response returned by `ChatService::search_messages`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SearchMessagesResult {
    pub query: String,
    pub total: i64,
    pub hits: Vec<ChatMessageSearchHit>,
}

/// Computes the next strictly increasing conversation `rev` given the current maximum `rev`.
#[must_use]
pub const fn compute_next_rev(current_max_rev: i64) -> i64 {
    if current_max_rev < 0 {
        1
    } else {
        current_max_rev.saturating_add(1)
    }
}

/// Applies edit-and-resend revision metadata onto a user message's `metadata_json`.
pub fn apply_edit_metadata(metadata: &mut Value, next_rev: i64, now: DateTime<Utc>) {
    if !metadata.is_object() {
        *metadata = json!({});
    }
    if let Some(obj) = metadata.as_object_mut() {
        obj.insert("rev".to_string(), json!(next_rev));
        obj.insert("edited".to_string(), json!(true));
        obj.insert("edited_at".to_string(), json!(now.to_rfc3339()));
    }
}

/// Builds initial metadata for a regenerated assistant message with monotonic `rev`.
#[must_use]
pub fn build_regenerate_metadata(
    next_rev: i64,
    source_message_id: MessageId,
    now: DateTime<Utc>,
) -> Value {
    json!({
        "rev": next_rev,
        "regenerated": true,
        "regenerated_at": now.to_rfc3339(),
        "regenerated_from_message_id": source_message_id,
    })
}

/// Truncates a string to at most `max_chars` Unicode scalar values, appending `…` if truncated.
#[must_use]
pub fn truncate_utf8(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggest_conversation_title_strips_markdown_commands_and_truncates_utf8() {
        assert_eq!(
            suggest_conversation_title("   "),
            DEFAULT_CONVERSATION_TITLE
        );
        assert_eq!(
            suggest_conversation_title("## 帮我梳理一下 P0-2 对话基座架构？\n顺便给个清单"),
            "帮我梳理一下 P0-2 对话基座架构"
        );
        assert_eq!(
            suggest_conversation_title("/tool kb_search {\"q\":\"pg17\"}"),
            "kb_search {\"q\":\"pg17\"}"
        );
        let long_cjk = "请帮我详细分析多空间权限隔离与长上下文压缩策略在生产环境下的性能表现和边界条件以及监控指标设计与自动化回归测试方案";
        let title = suggest_conversation_title(long_cjk);
        assert!(title.ends_with('…'));
        assert!(title.chars().count() <= MAX_AUTO_TITLE_CHARS + 1);
    }

    #[test]
    fn should_auto_title_detects_placeholders_only() {
        assert!(should_auto_title(""));
        assert!(should_auto_title("New conversation"));
        assert!(should_auto_title("new conversation"));
        assert!(should_auto_title("新对话"));
        assert!(!should_auto_title("Q1 Architecture Review"));
    }

    #[test]
    fn parse_workspace_ref_uri_validates_scheme_kind_uuid_and_optional_space()
    -> Result<(), Box<dyn std::error::Error>> {
        let doc_id = Uuid::new_v4();
        let space_id = SpaceId::new();

        let page = parse_workspace_ref_uri(&format!("fdb://page/{doc_id}"))?;
        assert_eq!(page.kind, WorkspaceRefKind::Page);
        assert_eq!(page.resource_id, doc_id);
        assert!(page.embedded_space_id.is_none());
        assert_eq!(page.canonical_uri, format!("fdb://page/{doc_id}"));

        let scoped_table = parse_workspace_ref_uri(&format!("fdb://{space_id}/table/{doc_id}"))?;
        assert_eq!(scoped_table.kind, WorkspaceRefKind::Table);
        assert_eq!(scoped_table.embedded_space_id, Some(space_id));
        assert_eq!(scoped_table.canonical_uri, format!("fdb://table/{doc_id}"));

        let file = parse_workspace_ref_uri(&format!("fdb://file/{doc_id}"))?;
        assert_eq!(file.kind, WorkspaceRefKind::File);

        let legacy_kb_doc = parse_workspace_ref_uri(&format!("fdb://{space_id}/kb/doc/{doc_id}"))?;
        assert_eq!(legacy_kb_doc.kind, WorkspaceRefKind::Page);
        assert_eq!(legacy_kb_doc.resource_id, doc_id);
        assert_eq!(legacy_kb_doc.embedded_space_id, Some(space_id));
        assert_eq!(legacy_kb_doc.canonical_uri, format!("fdb://page/{doc_id}"));

        let legacy_kb_page =
            parse_workspace_ref_uri(&format!("fdb://{space_id}/KB/PAGE/{doc_id}"))?;
        assert_eq!(legacy_kb_page.kind, WorkspaceRefKind::Page);
        assert_eq!(legacy_kb_page.embedded_space_id, Some(space_id));

        assert!(parse_workspace_ref_uri(&format!("fdb://{space_id}/other/doc/{doc_id}")).is_err());
        assert!(parse_workspace_ref_uri("https://example.com/page/123").is_err());
        assert!(parse_workspace_ref_uri("fdb://page/../etc/passwd").is_err());
        assert!(parse_workspace_ref_uri("fdb://unknown/not-a-uuid").is_err());
        assert!(parse_workspace_ref_uri(&format!("fdb://secret/{doc_id}")).is_err());
        Ok(())
    }

    #[test]
    fn restore_rich_context_from_metadata_recovers_citations_attachments_and_refs_within_space() {
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();
        let doc_a = fdbase_proto::DocumentId::new();
        let doc_b = fdbase_proto::DocumentId::new();

        let attachments = vec![ChatAttachment {
            id: Some("att-1".to_string()),
            name: "design.md".to_string(),
            mime_type: "text/markdown".to_string(),
            kind: Some(ChatAttachmentKind::Document),
            size_bytes: Some(256),
            blob_key: None,
            extracted_text: Some("Important design constraint".to_string()),
        }];
        let refs = vec![
            WorkspaceRefContext {
                uri: format!("fdb://page/{doc_a}"),
                kind: WorkspaceRefKind::Page,
                resource_id: doc_a.to_string(),
                space_id: space_a,
                title: "Architecture".to_string(),
                content_excerpt: "PG17 single SSOT".to_string(),
                metadata: json!({}),
            },
            WorkspaceRefContext {
                uri: format!("fdb://page/{doc_b}"),
                kind: WorkspaceRefKind::Page,
                resource_id: doc_b.to_string(),
                space_id: space_b,
                title: "Other Space Secret".to_string(),
                content_excerpt: "Must not leak".to_string(),
                metadata: json!({}),
            },
        ];
        let meta = json!({
            "citations": [
                {
                    "document_id": doc_a,
                    "title": "Architecture",
                    "space_id": space_a,
                    "excerpt": "Zero SQLite"
                },
                {
                    "document_id": doc_b,
                    "title": "Cross-Space Doc",
                    "space_id": space_b,
                    "excerpt": "Forbidden"
                }
            ],
            "attachments": attachments_metadata_json(&attachments),
            "workspace_refs": workspace_refs_metadata_json(&refs),
        });

        let (restored_citations, restored_rich) =
            restore_rich_context_from_metadata(&meta, space_a);
        assert_eq!(restored_citations.len(), 1);
        assert_eq!(restored_citations[0].citation.document_id, doc_a);
        assert_eq!(restored_citations[0].prompt_content, "Zero SQLite");
        assert_eq!(restored_rich.attachments.len(), 1);
        assert_eq!(
            restored_rich.attachments[0].extracted_text.as_deref(),
            Some("Important design constraint")
        );
        assert_eq!(restored_rich.workspace_refs.len(), 1);
        assert_eq!(restored_rich.workspace_refs[0].space_id, space_a);
        assert_eq!(
            restored_rich.workspace_refs[0].content_excerpt,
            "PG17 single SSOT"
        );
    }

    #[test]
    fn validate_attachments_infers_kind_rejects_traversal_and_bounds_excerpt()
    -> Result<(), Box<dyn std::error::Error>> {
        let ok = validate_and_normalize_attachments(vec![
            ChatAttachment {
                id: Some("a1".to_string()),
                name: "  diagram.png ".to_string(),
                mime_type: "image/png".to_string(),
                kind: None,
                size_bytes: Some(2048),
                blob_key: Some("blobs/2027/diagram.png".to_string()),
                extracted_text: None,
            },
            ChatAttachment {
                id: None,
                name: "main.rs".to_string(),
                mime_type: String::new(),
                kind: None,
                size_bytes: Some(128),
                blob_key: None,
                extracted_text: Some("fn main() {}".to_string()),
            },
        ])?;
        assert_eq!(ok[0].name, "diagram.png");
        assert_eq!(ok[0].kind, Some(ChatAttachmentKind::Image));
        assert_eq!(ok[1].kind, Some(ChatAttachmentKind::Code));

        let traversal = validate_and_normalize_attachments(vec![ChatAttachment {
            id: None,
            name: "evil.txt".to_string(),
            mime_type: "text/plain".to_string(),
            kind: None,
            size_bytes: None,
            blob_key: Some("../etc/passwd".to_string()),
            extracted_text: None,
        }]);
        assert!(traversal.is_err());
        Ok(())
    }

    #[test]
    fn search_helpers_escape_like_and_center_snippet_safely() {
        assert_eq!(escape_like_pattern("100%_test\\x"), r"100\%\_test\\x");
        let text = format!(
            "{}PG17 compaction divider summary{}",
            "前言上下文 ".repeat(20),
            " 后文详情".repeat(20)
        );
        let snippet = build_search_snippet(&text, "compaction", 60);
        assert!(snippet.contains("compaction"));
        assert!(snippet.starts_with('…'));
        assert!(snippet.ends_with('…'));
    }

    #[test]
    fn compaction_metadata_roundtrip_and_rev_increment_work()
    -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let record = CompactionRecord {
            summary: "Discussed P0-2 backend requirements".to_string(),
            compacted_count: 14,
            created_at: now,
            tokens_before: Some(18_000),
            tokens_after: Some(3_200),
            redaction_count: Some(1),
            anchor_message_id: None,
        };
        let mut meta = json!({ "model": "gpt-4o" });
        attach_compaction_metadata(&mut meta, &record);
        assert_eq!(meta["compaction_divider"], json!(true));
        let extracted = extract_compaction_record(&meta).ok_or("expected compaction record")?;
        assert_eq!(extracted, record);

        // Multiple compactions in the same turn must ALL be retained in order without dropping earlier records.
        let record2 = CompactionRecord {
            summary: "Second pass compaction".to_string(),
            compacted_count: 6,
            created_at: now,
            tokens_before: Some(12_000),
            tokens_after: Some(4_000),
            redaction_count: Some(0),
            anchor_message_id: None,
        };
        let mut multi_meta = json!({ "model": "gpt-4o" });
        attach_compaction_records_metadata(&mut multi_meta, &[record.clone(), record2.clone()]);
        let all = extract_compaction_records(&multi_meta);
        assert_eq!(all, vec![record, record2.clone()]);
        assert_eq!(extract_compaction_record(&multi_meta), Some(record2));

        assert_eq!(compute_next_rev(0), 1);
        assert_eq!(compute_next_rev(5), 6);
        let mut user_meta = json!({});
        apply_edit_metadata(&mut user_meta, 6, now);
        assert_eq!(user_meta["rev"], json!(6));
        assert_eq!(user_meta["edited"], json!(true));
        Ok(())
    }
}
