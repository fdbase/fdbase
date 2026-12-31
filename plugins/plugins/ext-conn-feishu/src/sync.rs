//! Incremental cursor sync state, antiloop echo filter, and normalized
//! [`SyncedItem`] output with CAS attachment metadata.

use std::collections::{BTreeSet, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

use crate::client::{
    FeishuClient, FeishuClientError, FeishuSourceKind, ORIGIN_ECHO_FIELD, ORIGIN_ECHO_VALUE,
    RawFeishuAttachment, RawFeishuItem,
};

/// Resumable incremental cursor persisted across pages and sidecar restarts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncCursor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_token: Option<String>,
    #[serde(default)]
    pub last_modified_ts: i64,
    #[serde(default)]
    pub synced_ids: BTreeSet<String>,
    #[serde(default)]
    pub pages_fetched: u32,
}

impl SyncCursor {
    /// Serializes cursor state into compact JSON for durable restart handoff.
    pub fn to_json_string(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }

    /// Restores cursor state from JSON produced by [`SyncCursor::to_json_string`].
    pub fn from_json_str(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }
}

/// Content-addressed storage (CAS) metadata attached to a normalized [`SyncedItem`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CasAttachmentMeta {
    pub cas_digest: String,
    pub source_file_token: String,
    pub filename: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    pub cas_status: String,
}

/// Normalized FDBase connector item produced by incremental Feishu sync.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedItem {
    pub item_id: String,
    pub source: FeishuSourceKind,
    pub external_id: String,
    pub title: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub modified_ts: i64,
    pub content_sha256: String,
    pub attachments: Vec<CasAttachmentMeta>,
    pub metadata: Value,
}

/// Input parameters for an incremental Feishu pull run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncRequest {
    pub source: FeishuSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work_item_type: Option<String>,
    #[serde(default = "default_page_size")]
    pub page_size: u32,
    #[serde(default = "default_max_pages")]
    pub max_pages: u32,
    #[serde(default)]
    pub cursor: SyncCursor,
}

const fn default_page_size() -> u32 {
    50
}

const fn default_max_pages() -> u32 {
    10
}

impl SyncRequest {
    /// Returns a stable scope key used to isolate stored cursors per source target.
    #[must_use]
    pub fn scope_key(&self, host_space_id: &str) -> String {
        let target = match self.source {
            FeishuSourceKind::Docs => self.space_id.as_deref().unwrap_or("default").to_string(),
            FeishuSourceKind::Drive => self.folder_token.as_deref().unwrap_or("root").to_string(),
            FeishuSourceKind::Bitable => format!(
                "{}:{}",
                self.app_token.as_deref().unwrap_or_default(),
                self.table_id.as_deref().unwrap_or_default()
            ),
            FeishuSourceKind::Project => format!(
                "{}:{}",
                self.project_key.as_deref().unwrap_or_default(),
                self.work_item_type.as_deref().unwrap_or("*")
            ),
        };
        format!(
            "{}:{}:{}",
            host_space_id.trim(),
            self.source.as_str(),
            target
        )
    }
}

/// Output of an incremental pull execution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPullResult {
    pub source: FeishuSourceKind,
    pub items: Vec<SyncedItem>,
    pub cursor: SyncCursor,
    pub has_more: bool,
    pub pages_fetched_this_run: u32,
    pub fetched_raw_count: usize,
    pub dropped_echo_count: usize,
    pub dropped_echo_ids: Vec<String>,
    pub skipped_unchanged_count: usize,
}

/// Thread-safe async in-memory store for resumable [`SyncCursor`] state.
#[derive(Debug, Default)]
pub struct SyncStateStore {
    cursors: RwLock<HashMap<String, SyncCursor>>,
}

impl SyncStateStore {
    /// Loads a stored cursor by key, returning a fresh default cursor if absent.
    pub async fn get(&self, key: &str) -> SyncCursor {
        let guard = self.cursors.read().await;
        guard.get(key).cloned().unwrap_or_default()
    }

    /// Saves the latest cursor state for `key`.
    pub async fn put(&self, key: impl Into<String>, cursor: SyncCursor) {
        let mut guard = self.cursors.write().await;
        guard.insert(key.into(), cursor);
    }

    /// Returns a snapshot of all tracked cursors.
    pub async fn snapshot(&self) -> HashMap<String, SyncCursor> {
        let guard = self.cursors.read().await;
        guard.clone()
    }

    /// Returns the number of tracked cursor scopes.
    pub async fn len(&self) -> usize {
        let guard = self.cursors.read().await;
        guard.len()
    }
}

/// Returns `true` when an upstream Feishu item carries a self-originated FDBase
/// antiloop tag (`origin_echo == "fdbase"`), either directly or inside metadata.
#[must_use]
pub fn is_self_origin_echo(origin_echo: Option<&str>, metadata: &Value) -> bool {
    if let Some(tag) = origin_echo
        && tag.trim().eq_ignore_ascii_case(ORIGIN_ECHO_VALUE)
    {
        return true;
    }

    for candidate in [
        metadata.get(ORIGIN_ECHO_FIELD),
        metadata.get("_fdbase_origin_echo"),
        metadata.get("originEcho"),
        metadata
            .get("fields")
            .and_then(|f| f.get(ORIGIN_ECHO_FIELD)),
        metadata
            .get("fields")
            .and_then(|f| f.get("_fdbase_origin_echo")),
        metadata.get("extra").and_then(|e| e.get(ORIGIN_ECHO_FIELD)),
    ] {
        if let Some(tag) = candidate.and_then(Value::as_str)
            && tag.trim().eq_ignore_ascii_case(ORIGIN_ECHO_VALUE)
        {
            return true;
        }
    }

    false
}

/// Computes canonical item identifier (`feishu:<source>:<external_id>`).
#[must_use]
pub fn canonical_item_id(source: FeishuSourceKind, external_id: &str) -> String {
    format!("feishu:{}:{}", source.as_str(), external_id.trim())
}

/// Normalizes a raw attachment into a CAS-ready [`CasAttachmentMeta`].
#[must_use]
pub fn normalize_cas_attachment(raw: &RawFeishuAttachment) -> CasAttachmentMeta {
    if let Some(valid_sha) = raw
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return CasAttachmentMeta {
            cas_digest: format!("sha256:{}", valid_sha.to_ascii_lowercase()),
            source_file_token: raw.file_token.clone(),
            filename: raw.name.clone(),
            mime_type: raw.mime_type.clone(),
            size_bytes: raw.size_bytes,
            download_url: raw.download_url.clone(),
            cas_status: "verified_digest".to_string(),
        };
    }

    let mut hasher = Sha256::new();
    hasher.update(raw.file_token.as_bytes());
    hasher.update(b":");
    hasher.update(raw.name.as_bytes());
    hasher.update(b":");
    hasher.update(raw.size_bytes.unwrap_or(0).to_string().as_bytes());
    let digest = hex::encode(hasher.finalize());

    CasAttachmentMeta {
        cas_digest: format!("sha256:{digest}"),
        source_file_token: raw.file_token.clone(),
        filename: raw.name.clone(),
        mime_type: raw.mime_type.clone(),
        size_bytes: raw.size_bytes,
        download_url: raw.download_url.clone(),
        cas_status: "pending_ingest".to_string(),
    }
}

/// Normalizes a [`RawFeishuItem`] into an FDBase [`SyncedItem`].
#[must_use]
pub fn normalize_item(raw: RawFeishuItem) -> SyncedItem {
    let item_id = canonical_item_id(raw.source, &raw.external_id);
    let mut hasher = Sha256::new();
    hasher.update(raw.title.as_bytes());
    hasher.update(b"\n");
    hasher.update(raw.content.as_bytes());
    let content_sha256 = hex::encode(hasher.finalize());

    let attachments = raw
        .attachments
        .iter()
        .map(normalize_cas_attachment)
        .collect();

    SyncedItem {
        item_id,
        source: raw.source,
        external_id: raw.external_id,
        title: raw.title,
        content: raw.content,
        url: raw.url,
        modified_ts: raw.modified_ts,
        content_sha256,
        attachments,
        metadata: raw.metadata,
    }
}

/// Pulls up to `req.max_pages` pages from Feishu, advancing the incremental
/// [`SyncCursor`], suppressing self-originated echoes, and returning normalized
/// [`SyncedItem`] records.
pub async fn pull_incremental(
    client: &FeishuClient,
    req: &SyncRequest,
) -> Result<SyncPullResult, FeishuClientError> {
    let page_size = req.page_size.clamp(1, 100);
    let max_pages = req.max_pages.clamp(1, 50);

    let mut cursor = req.cursor.clone();
    let baseline_ts = cursor.last_modified_ts;
    let resumed_mid_pagination = cursor.page_token.is_some();

    let mut items = Vec::new();
    let mut dropped_echo_ids = Vec::new();
    let mut fetched_raw_count = 0usize;
    let mut skipped_unchanged_count = 0usize;
    let mut pages_fetched_this_run = 0u32;
    let mut has_more = false;

    for _ in 0..max_pages {
        let current_token = cursor.page_token.clone();
        let page = match req.source {
            FeishuSourceKind::Docs => {
                client
                    .list_docs_page(req.space_id.as_deref(), current_token.as_deref(), page_size)
                    .await?
            }
            FeishuSourceKind::Drive => {
                client
                    .list_drive_files_page(
                        req.folder_token.as_deref(),
                        current_token.as_deref(),
                        page_size,
                    )
                    .await?
            }
            FeishuSourceKind::Bitable => {
                let app_token = req.app_token.as_deref().ok_or_else(|| {
                    FeishuClientError::InvalidInput(
                        "app_token is required for bitable sync".to_string(),
                    )
                })?;
                let table_id = req.table_id.as_deref().ok_or_else(|| {
                    FeishuClientError::InvalidInput(
                        "table_id is required for bitable sync".to_string(),
                    )
                })?;
                client
                    .list_bitable_records_page(
                        app_token,
                        table_id,
                        current_token.as_deref(),
                        page_size,
                    )
                    .await?
            }
            FeishuSourceKind::Project => {
                let project_key = req.project_key.as_deref().ok_or_else(|| {
                    FeishuClientError::InvalidInput(
                        "project_key is required for project sync".to_string(),
                    )
                })?;
                client
                    .list_project_work_items_page(
                        project_key,
                        req.work_item_type.as_deref(),
                        current_token.as_deref(),
                        page_size,
                    )
                    .await?
            }
        };

        pages_fetched_this_run = pages_fetched_this_run.saturating_add(1);
        cursor.pages_fetched = cursor.pages_fetched.saturating_add(1);

        for raw in page.items {
            fetched_raw_count = fetched_raw_count.saturating_add(1);

            if is_self_origin_echo(raw.origin_echo.as_deref(), &raw.metadata) {
                dropped_echo_ids.push(raw.external_id);
                continue;
            }

            let item_id = canonical_item_id(raw.source, &raw.external_id);
            let already_synced = cursor.synced_ids.contains(&item_id);
            if already_synced && raw.modified_ts <= baseline_ts {
                skipped_unchanged_count = skipped_unchanged_count.saturating_add(1);
                continue;
            }
            if !resumed_mid_pagination
                && baseline_ts > 0
                && raw.modified_ts > 0
                && raw.modified_ts < baseline_ts
            {
                skipped_unchanged_count = skipped_unchanged_count.saturating_add(1);
                continue;
            }

            if raw.modified_ts > cursor.last_modified_ts {
                cursor.last_modified_ts = raw.modified_ts;
            }
            cursor.synced_ids.insert(item_id);
            items.push(normalize_item(raw));
        }

        if page.has_more {
            match page.page_token {
                Some(next_token) if current_token.as_deref() != Some(next_token.as_str()) => {
                    cursor.page_token = Some(next_token);
                    has_more = true;
                }
                _ => {
                    cursor.page_token = None;
                    has_more = false;
                    break;
                }
            }
        } else {
            cursor.page_token = None;
            has_more = false;
            break;
        }
    }

    let dropped_echo_count = dropped_echo_ids.len();
    Ok(SyncPullResult {
        source: req.source,
        items,
        cursor,
        has_more,
        pages_fetched_this_run,
        fetched_raw_count,
        dropped_echo_count,
        dropped_echo_ids,
        skipped_unchanged_count,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn antiloop_detects_direct_and_nested_fdbase_echo_markers() {
        assert!(is_self_origin_echo(Some("fdbase"), &Value::Null));
        assert!(is_self_origin_echo(Some("  FDBASE "), &Value::Null));
        assert!(is_self_origin_echo(
            None,
            &json!({ "fields": { "origin_echo": "fdbase" } })
        ));
        assert!(is_self_origin_echo(
            None,
            &json!({ "extra": { "origin_echo": "fdbase" } })
        ));
        assert!(!is_self_origin_echo(Some("feishu"), &Value::Null));
        assert!(!is_self_origin_echo(
            None,
            &json!({ "fields": { "origin_echo": "external_crm" } })
        ));
    }

    #[test]
    fn cursor_roundtrips_json_and_cas_attachment_handles_verified_and_pending_digests()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut cursor = SyncCursor {
            page_token: Some("pt_2".to_string()),
            last_modified_ts: 1_700_000_200,
            synced_ids: BTreeSet::new(),
            pages_fetched: 1,
        };
        cursor.synced_ids.insert("feishu:bitable:rec_1".to_string());

        let encoded = cursor.to_json_string()?;
        let decoded = SyncCursor::from_json_str(&encoded)?;
        assert_eq!(decoded, cursor);

        let verified = normalize_cas_attachment(&RawFeishuAttachment {
            file_token: "boxcn_1".to_string(),
            name: "spec.pdf".to_string(),
            mime_type: Some("application/pdf".to_string()),
            size_bytes: Some(2048),
            sha256: Some("A".repeat(64)),
            download_url: Some("https://open.feishu.cn/file/boxcn_1".to_string()),
        });
        assert_eq!(verified.cas_status, "verified_digest");
        assert_eq!(verified.cas_digest, format!("sha256:{}", "a".repeat(64)));

        let pending = normalize_cas_attachment(&RawFeishuAttachment {
            file_token: "boxcn_2".to_string(),
            name: "diagram.png".to_string(),
            mime_type: Some("image/png".to_string()),
            size_bytes: Some(4096),
            sha256: None,
            download_url: None,
        });
        assert_eq!(pending.cas_status, "pending_ingest");
        assert!(pending.cas_digest.starts_with("sha256:"));
        assert_eq!(pending.cas_digest.len(), 7 + 64);
        Ok(())
    }
}
