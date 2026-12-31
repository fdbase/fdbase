//! Async Feishu Open Platform API client with tenant token caching, paginated
//! Docs/Drive/Bitable/Project fetchers, ACL listing, and antiloop-tagged writeback.

use std::env;
use std::time::Duration;

use chrono::Utc;
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;
use tokio::sync::RwLock;

use crate::acl::FeishuCollaborator;

/// Default Feishu Open Platform API base URL.
pub const DEFAULT_FEISHU_API_BASE: &str = "https://open.feishu.cn/open-apis";

/// HTTP header propagated on writeback calls to prevent bidirectional sync loops.
pub const ORIGIN_ECHO_HEADER: &str = "x-fdbase-origin-echo";

/// Idempotency header forwarded on writeback calls when provided.
pub const IDEMPOTENCY_KEY_HEADER: &str = "x-idempotency-key";

/// Canonical `origin_echo` value identifying records written by FDBase.
pub const ORIGIN_ECHO_VALUE: &str = "fdbase";

/// Metadata/field key carrying the antiloop origin tag.
pub const ORIGIN_ECHO_FIELD: &str = "origin_echo";

const TOKEN_REFRESH_MARGIN_SECS: i64 = 120;
const DEFAULT_TIMEOUT_SECS: u64 = 20;

/// Unified Feishu connector source domain merged into `ext-conn-feishu`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeishuSourceKind {
    Docs,
    Drive,
    Bitable,
    Project,
}

impl FeishuSourceKind {
    /// Returns the canonical lowercase slug for this source kind.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Docs => "docs",
            Self::Drive => "drive",
            Self::Bitable => "bitable",
            Self::Project => "project",
        }
    }
}

/// Errors returned by [`FeishuClient`].
#[derive(Debug, Error)]
pub enum FeishuClientError {
    #[error("invalid connector input: {0}")]
    InvalidInput(String),

    #[error("feishu authentication error: {0}")]
    Auth(String),

    #[error("feishu http transport error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("feishu api error (code={code}) on {endpoint}: {msg}")]
    Api {
        code: i64,
        msg: String,
        endpoint: String,
    },

    #[error("unexpected feishu api response: {0}")]
    InvalidResponse(String),
}

/// Runtime configuration for [`FeishuClient`].
#[derive(Debug, Clone)]
pub struct FeishuClientConfig {
    pub api_base: String,
    pub app_id: String,
    pub app_secret: String,
    pub request_timeout: Duration,
}

impl FeishuClientConfig {
    /// Constructs a configuration with explicit credentials and API base URL.
    #[must_use]
    pub fn new(
        api_base: impl Into<String>,
        app_id: impl Into<String>,
        app_secret: impl Into<String>,
    ) -> Self {
        let base = api_base.into();
        let trimmed = base.trim().trim_end_matches('/');
        let resolved_base = if trimmed.is_empty() {
            DEFAULT_FEISHU_API_BASE.to_string()
        } else {
            trimmed.to_string()
        };
        Self {
            api_base: resolved_base,
            app_id: app_id.into(),
            app_secret: app_secret.into(),
            request_timeout: Duration::from_secs(DEFAULT_TIMEOUT_SECS),
        }
    }

    /// Loads configuration from `FEISHU_API_BASE`, `FEISHU_APP_ID`, and `FEISHU_APP_SECRET`.
    #[must_use]
    pub fn from_env() -> Self {
        let api_base =
            env::var("FEISHU_API_BASE").unwrap_or_else(|_| DEFAULT_FEISHU_API_BASE.to_string());
        let app_id = env::var("FEISHU_APP_ID").unwrap_or_default();
        let app_secret = env::var("FEISHU_APP_SECRET").unwrap_or_default();
        Self::new(api_base, app_id, app_secret)
    }

    /// Returns true if both `app_id` and `app_secret` are non-empty.
    #[must_use]
    pub fn has_credentials(&self) -> bool {
        !self.app_id.trim().is_empty() && !self.app_secret.trim().is_empty()
    }
}

/// Generic paginated response returned by Feishu list endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeishuPage<T> {
    pub items: Vec<T>,
    pub has_more: bool,
    pub page_token: Option<String>,
}

/// Raw attachment descriptor extracted from Feishu Docs, Drive, Bitable, or Project items.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawFeishuAttachment {
    pub file_token: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
}

/// Raw item fetched from any Feishu source before incremental/antiloop normalization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawFeishuItem {
    pub source: FeishuSourceKind,
    pub external_id: String,
    pub title: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub modified_ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_echo: Option<String>,
    #[serde(default)]
    pub attachments: Vec<RawFeishuAttachment>,
    #[serde(default)]
    pub metadata: Value,
}

/// Request payload for writing back a Feishu Bitable record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WritebackRecordRequest {
    pub app_token: String,
    pub table_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
    pub fields: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_echo: Option<String>,
}

/// Result returned after a successful Feishu Bitable writeback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WritebackRecordResult {
    pub record_id: String,
    pub operation: String,
    pub origin_echo: String,
    pub fields: Value,
}

#[derive(Debug, Clone)]
struct CachedTenantToken {
    token: String,
    expires_at_ts: i64,
}

/// Async Feishu Open Platform HTTP client with tenant access token caching.
pub struct FeishuClient {
    config: FeishuClientConfig,
    http: reqwest::Client,
    token_cache: RwLock<Option<CachedTenantToken>>,
}

impl FeishuClient {
    /// Builds a new [`FeishuClient`] with configured request timeout.
    pub fn new(config: FeishuClientConfig) -> Result<Self, FeishuClientError> {
        let http = reqwest::Client::builder()
            .timeout(config.request_timeout)
            .build()?;
        Ok(Self {
            config,
            http,
            token_cache: RwLock::new(None),
        })
    }

    /// Returns the configured Feishu API base URL.
    #[must_use]
    pub fn api_base(&self) -> &str {
        &self.config.api_base
    }

    /// Returns whether app credentials are configured.
    #[must_use]
    pub fn has_credentials(&self) -> bool {
        self.config.has_credentials()
    }

    /// Clears the cached tenant access token so the next request refreshes it.
    pub async fn invalidate_token(&self) {
        let mut guard = self.token_cache.write().await;
        *guard = None;
    }

    /// Returns a valid `tenant_access_token`, reusing the cached token when unexpired.
    pub async fn tenant_access_token(&self) -> Result<String, FeishuClientError> {
        let now = Utc::now().timestamp();
        {
            let guard = self.token_cache.read().await;
            if let Some(ref cached) = *guard
                && cached.expires_at_ts.saturating_sub(now) > TOKEN_REFRESH_MARGIN_SECS
            {
                return Ok(cached.token.clone());
            }
        }

        let mut write_guard = self.token_cache.write().await;
        let refreshed_now = Utc::now().timestamp();
        if let Some(ref cached) = *write_guard
            && cached.expires_at_ts.saturating_sub(refreshed_now) > TOKEN_REFRESH_MARGIN_SECS
        {
            return Ok(cached.token.clone());
        }

        if !self.config.has_credentials() {
            return Err(FeishuClientError::Auth(
                "FEISHU_APP_ID and FEISHU_APP_SECRET are required".to_string(),
            ));
        }

        let endpoint = "/auth/v3/tenant_access_token/internal";
        let url = format!("{}{endpoint}", self.config.api_base);
        let resp = self
            .http
            .post(&url)
            .json(&json!({
                "app_id": self.config.app_id,
                "app_secret": self.config.app_secret,
            }))
            .send()
            .await?
            .error_for_status()?;

        let body: TenantTokenResponse = resp.json().await?;
        if body.code != 0 {
            return Err(FeishuClientError::Api {
                code: body.code,
                msg: body.msg,
                endpoint: endpoint.to_string(),
            });
        }
        let token = body
            .tenant_access_token
            .filter(|t| !t.trim().is_empty())
            .ok_or_else(|| {
                FeishuClientError::InvalidResponse(
                    "tenant_access_token missing from auth response".to_string(),
                )
            })?;
        let ttl_secs = body.expire.max(60);
        let expires_at_ts = Utc::now().timestamp().saturating_add(ttl_secs);

        *write_guard = Some(CachedTenantToken {
            token: token.clone(),
            expires_at_ts,
        });
        Ok(token)
    }

    /// Lists a single page of Feishu Docs documents.
    pub async fn list_docs_page(
        &self,
        space_id: Option<&str>,
        page_token: Option<&str>,
        page_size: u32,
    ) -> Result<FeishuPage<RawFeishuItem>, FeishuClientError> {
        let mut query = vec![("page_size".to_string(), page_size.clamp(1, 100).to_string())];
        if let Some(sid) = space_id.filter(|s| !s.trim().is_empty()) {
            query.push(("space_id".to_string(), sid.trim().to_string()));
        }
        if let Some(pt) = page_token.filter(|s| !s.trim().is_empty()) {
            query.push(("page_token".to_string(), pt.trim().to_string()));
        }

        let data: DocsPageData = self.get_feishu_data("/docx/v1/documents", &query).await?;
        let items = data
            .items
            .into_iter()
            .map(|doc| {
                let origin_echo = doc
                    .origin_echo
                    .or_else(|| extract_origin_echo_from_value(&doc.metadata));
                RawFeishuItem {
                    source: FeishuSourceKind::Docs,
                    external_id: doc.document_id,
                    title: doc.title,
                    content: doc.content.unwrap_or_default(),
                    url: doc.url,
                    modified_ts: doc.modified_ts,
                    origin_echo,
                    attachments: doc.attachments,
                    metadata: doc.metadata,
                }
            })
            .collect();

        Ok(FeishuPage {
            items,
            has_more: data.has_more,
            page_token: normalize_opt_string(data.page_token),
        })
    }

    /// Lists a single page of Feishu Drive files.
    pub async fn list_drive_files_page(
        &self,
        folder_token: Option<&str>,
        page_token: Option<&str>,
        page_size: u32,
    ) -> Result<FeishuPage<RawFeishuItem>, FeishuClientError> {
        let mut query = vec![("page_size".to_string(), page_size.clamp(1, 100).to_string())];
        if let Some(ft) = folder_token.filter(|s| !s.trim().is_empty()) {
            query.push(("folder_token".to_string(), ft.trim().to_string()));
        }
        if let Some(pt) = page_token.filter(|s| !s.trim().is_empty()) {
            query.push(("page_token".to_string(), pt.trim().to_string()));
        }

        let data: DrivePageData = self.get_feishu_data("/drive/v1/files", &query).await?;
        let items = data
            .files
            .into_iter()
            .map(|file| {
                let origin_echo = file
                    .origin_echo
                    .or_else(|| extract_origin_echo_from_value(&file.metadata));
                let mut attachments = file.attachments;
                if attachments.is_empty() && !file.token.trim().is_empty() {
                    attachments.push(RawFeishuAttachment {
                        file_token: file.token.clone(),
                        name: file.name.clone(),
                        mime_type: file.mime_type.clone(),
                        size_bytes: file.size_bytes,
                        sha256: file.sha256.clone(),
                        download_url: file.url.clone(),
                    });
                }
                RawFeishuItem {
                    source: FeishuSourceKind::Drive,
                    external_id: file.token,
                    title: file.name,
                    content: file.summary.unwrap_or_default(),
                    url: file.url,
                    modified_ts: file.modified_time,
                    origin_echo,
                    attachments,
                    metadata: json!({
                        "file_type": file.file_type,
                        "extra": file.metadata,
                    }),
                }
            })
            .collect();

        Ok(FeishuPage {
            items,
            has_more: data.has_more,
            page_token: normalize_opt_string(data.next_page_token.or(data.page_token)),
        })
    }

    /// Lists a single page of Feishu Bitable records.
    pub async fn list_bitable_records_page(
        &self,
        app_token: &str,
        table_id: &str,
        page_token: Option<&str>,
        page_size: u32,
    ) -> Result<FeishuPage<RawFeishuItem>, FeishuClientError> {
        let safe_app = validate_path_segment("app_token", app_token)?;
        let safe_table = validate_path_segment("table_id", table_id)?;
        let endpoint = format!("/bitable/v1/apps/{safe_app}/tables/{safe_table}/records");

        let mut query = vec![("page_size".to_string(), page_size.clamp(1, 100).to_string())];
        if let Some(pt) = page_token.filter(|s| !s.trim().is_empty()) {
            query.push(("page_token".to_string(), pt.trim().to_string()));
        }

        let data: BitablePageData = self.get_feishu_data(&endpoint, &query).await?;
        let items = data
            .items
            .into_iter()
            .map(|rec| {
                let fields_val = Value::Object(rec.fields.clone());
                let origin_echo = rec
                    .origin_echo
                    .or_else(|| extract_origin_echo_from_value(&fields_val));
                let title = rec
                    .fields
                    .get("title")
                    .or_else(|| rec.fields.get("Title"))
                    .or_else(|| rec.fields.get("name"))
                    .or_else(|| rec.fields.get("Name"))
                    .and_then(Value::as_str)
                    .map_or_else(|| rec.record_id.clone(), ToString::to_string);
                let content = serde_json::to_string(&fields_val).unwrap_or_default();
                let mut attachments = rec.attachments;
                attachments.extend(extract_bitable_attachments(&rec.fields));

                RawFeishuItem {
                    source: FeishuSourceKind::Bitable,
                    external_id: rec.record_id,
                    title,
                    content,
                    url: rec.record_url,
                    modified_ts: rec.last_modified_time,
                    origin_echo,
                    attachments,
                    metadata: json!({
                        "app_token": safe_app,
                        "table_id": safe_table,
                        "fields": fields_val,
                    }),
                }
            })
            .collect();

        Ok(FeishuPage {
            items,
            has_more: data.has_more,
            page_token: normalize_opt_string(data.page_token),
        })
    }

    /// Lists a single page of Feishu Project work items.
    pub async fn list_project_work_items_page(
        &self,
        project_key: &str,
        work_item_type: Option<&str>,
        page_token: Option<&str>,
        page_size: u32,
    ) -> Result<FeishuPage<RawFeishuItem>, FeishuClientError> {
        let safe_project = validate_path_segment("project_key", project_key)?;
        let endpoint = format!("/project/v1/projects/{safe_project}/work_items");

        let mut query = vec![("page_size".to_string(), page_size.clamp(1, 100).to_string())];
        if let Some(wit) = work_item_type.filter(|s| !s.trim().is_empty()) {
            query.push(("work_item_type".to_string(), wit.trim().to_string()));
        }
        if let Some(pt) = page_token.filter(|s| !s.trim().is_empty()) {
            query.push(("page_token".to_string(), pt.trim().to_string()));
        }

        let data: ProjectPageData = self.get_feishu_data(&endpoint, &query).await?;
        let items = data
            .items
            .into_iter()
            .map(|wi| {
                let origin_echo = wi
                    .origin_echo
                    .or_else(|| extract_origin_echo_from_value(&wi.metadata));
                RawFeishuItem {
                    source: FeishuSourceKind::Project,
                    external_id: wi.work_item_id,
                    title: wi.name,
                    content: wi.description.unwrap_or_default(),
                    url: wi.url,
                    modified_ts: wi.updated_at,
                    origin_echo,
                    attachments: wi.attachments,
                    metadata: json!({
                        "project_key": safe_project,
                        "status": wi.status,
                        "extra": wi.metadata,
                    }),
                }
            })
            .collect();

        Ok(FeishuPage {
            items,
            has_more: data.has_more,
            page_token: normalize_opt_string(data.page_token),
        })
    }

    /// Lists a single page of Feishu resource collaborators for ACL mirroring.
    pub async fn list_collaborators_page(
        &self,
        resource_token: &str,
        resource_type: &str,
        page_token: Option<&str>,
        page_size: u32,
    ) -> Result<FeishuPage<FeishuCollaborator>, FeishuClientError> {
        let safe_token = validate_path_segment("resource_token", resource_token)?;
        let safe_type = resource_type.trim();
        if safe_type.is_empty() {
            return Err(FeishuClientError::InvalidInput(
                "resource_type must not be empty".to_string(),
            ));
        }

        let endpoint = format!("/drive/v1/permissions/{safe_token}/members");
        let mut query = vec![
            ("type".to_string(), safe_type.to_string()),
            ("fields".to_string(), "*".to_string()),
            ("page_size".to_string(), page_size.clamp(1, 100).to_string()),
        ];
        if let Some(pt) = page_token.filter(|s| !s.trim().is_empty()) {
            query.push(("page_token".to_string(), pt.trim().to_string()));
        }

        let data: CollaboratorPageData = self.get_feishu_data(&endpoint, &query).await?;
        Ok(FeishuPage {
            items: data.items,
            has_more: data.has_more,
            page_token: normalize_opt_string(data.page_token),
        })
    }

    /// Paginates through all collaborators of a Feishu resource up to `max_pages`.
    pub async fn list_all_collaborators(
        &self,
        resource_token: &str,
        resource_type: &str,
        max_pages: usize,
    ) -> Result<Vec<FeishuCollaborator>, FeishuClientError> {
        let page_limit = max_pages.clamp(1, 50);
        let mut all = Vec::new();
        let mut page_token: Option<String> = None;

        for _ in 0..page_limit {
            let page = self
                .list_collaborators_page(resource_token, resource_type, page_token.as_deref(), 50)
                .await?;
            all.extend(page.items);
            if !page.has_more {
                break;
            }
            match page.page_token {
                Some(next) if page_token.as_deref() != Some(next.as_str()) => {
                    page_token = Some(next);
                }
                _ => break,
            }
        }

        Ok(all)
    }

    /// Creates or updates a Feishu Bitable record with antiloop `origin_echo`
    /// header (`x-fdbase-origin-echo`) and payload metadata tagging.
    pub async fn writeback_bitable_record(
        &self,
        req: &WritebackRecordRequest,
    ) -> Result<WritebackRecordResult, FeishuClientError> {
        let safe_app = validate_path_segment("app_token", &req.app_token)?;
        let safe_table = validate_path_segment("table_id", &req.table_id)?;
        let token = self.tenant_access_token().await?;

        let origin_tag = req
            .origin_echo
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(ORIGIN_ECHO_VALUE)
            .to_string();

        let mut tagged_fields = req.fields.clone();
        tagged_fields.insert(
            ORIGIN_ECHO_FIELD.to_string(),
            Value::String(origin_tag.clone()),
        );

        let payload = json!({
            "fields": Value::Object(tagged_fields.clone()),
            "origin_echo": origin_tag,
        });

        let mut headers = HeaderMap::new();
        let auth_val = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|err| FeishuClientError::Auth(format!("invalid bearer token: {err}")))?;
        headers.insert(AUTHORIZATION, auth_val);

        let echo_val = HeaderValue::from_str(&origin_tag).map_err(|err| {
            FeishuClientError::InvalidInput(format!("invalid origin_echo header value: {err}"))
        })?;
        headers.insert(HeaderName::from_static(ORIGIN_ECHO_HEADER), echo_val);

        if let Some(idem) = req
            .idempotency_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let idem_val = HeaderValue::from_str(idem).map_err(|err| {
                FeishuClientError::InvalidInput(format!("invalid idempotency_key header: {err}"))
            })?;
            headers.insert(HeaderName::from_static(IDEMPOTENCY_KEY_HEADER), idem_val);
        }

        let (operation, endpoint, response) = match req
            .record_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(record_id) => {
                let safe_rec = validate_path_segment("record_id", record_id)?;
                let ep =
                    format!("/bitable/v1/apps/{safe_app}/tables/{safe_table}/records/{safe_rec}");
                let url = format!("{}{ep}", self.config.api_base);
                let resp = self
                    .http
                    .put(&url)
                    .headers(headers)
                    .json(&payload)
                    .send()
                    .await?
                    .error_for_status()?;
                ("update".to_string(), ep, resp)
            }
            None => {
                let ep = format!("/bitable/v1/apps/{safe_app}/tables/{safe_table}/records");
                let url = format!("{}{ep}", self.config.api_base);
                let resp = self
                    .http
                    .post(&url)
                    .headers(headers)
                    .json(&payload)
                    .send()
                    .await?
                    .error_for_status()?;
                ("create".to_string(), ep, resp)
            }
        };

        let envelope: FeishuApiEnvelope<WritebackRecordData> = response.json().await?;
        if envelope.code != 0 {
            return Err(FeishuClientError::Api {
                code: envelope.code,
                msg: envelope.msg,
                endpoint,
            });
        }

        let data = envelope.data.ok_or_else(|| {
            FeishuClientError::InvalidResponse(format!("missing data payload on {endpoint}"))
        })?;
        let record_id = if data.record.record_id.trim().is_empty() {
            req.record_id.clone().unwrap_or_default()
        } else {
            data.record.record_id
        };
        if record_id.trim().is_empty() {
            return Err(FeishuClientError::InvalidResponse(
                "writeback response did not include record_id".to_string(),
            ));
        }

        let returned_fields = if data.record.fields.is_null() {
            Value::Object(tagged_fields)
        } else {
            data.record.fields
        };

        Ok(WritebackRecordResult {
            record_id,
            operation,
            origin_echo: origin_tag,
            fields: returned_fields,
        })
    }

    async fn get_feishu_data<T: for<'de> Deserialize<'de>>(
        &self,
        endpoint: &str,
        query: &[(String, String)],
    ) -> Result<T, FeishuClientError> {
        let token = self.tenant_access_token().await?;
        let url = format!("{}{endpoint}", self.config.api_base);
        let resp = self
            .http
            .get(&url)
            .bearer_auth(token)
            .query(query)
            .send()
            .await?
            .error_for_status()?;

        let envelope: FeishuApiEnvelope<T> = resp.json().await?;
        if envelope.code != 0 {
            return Err(FeishuClientError::Api {
                code: envelope.code,
                msg: envelope.msg,
                endpoint: endpoint.to_string(),
            });
        }
        envelope.data.ok_or_else(|| {
            FeishuClientError::InvalidResponse(format!("missing data object from {endpoint}"))
        })
    }
}

/// Validates a single URL path segment against empty strings, slashes, and traversal.
pub fn validate_path_segment<'a>(field: &str, raw: &'a str) -> Result<&'a str, FeishuClientError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(FeishuClientError::InvalidInput(format!(
            "{field} must not be empty"
        )));
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err(FeishuClientError::InvalidInput(format!(
            "{field} contains forbidden path characters"
        )));
    }
    Ok(trimmed)
}

fn normalize_opt_string(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn extract_origin_echo_from_value(value: &Value) -> Option<String> {
    for key in [ORIGIN_ECHO_FIELD, "_fdbase_origin_echo", "originEcho"] {
        if let Some(s) = value.get(key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_bitable_attachments(fields: &Map<String, Value>) -> Vec<RawFeishuAttachment> {
    let mut out = Vec::new();
    for val in fields.values() {
        let Some(arr) = val.as_array() else {
            continue;
        };
        for item in arr {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(file_token) = obj
                .get("file_token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(file_token)
                .to_string();
            let mime_type = obj
                .get("type")
                .or_else(|| obj.get("mime_type"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let size_bytes = obj
                .get("size")
                .or_else(|| obj.get("size_bytes"))
                .and_then(Value::as_u64);
            let sha256 = obj
                .get("sha256")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let download_url = obj
                .get("url")
                .or_else(|| obj.get("tmp_url"))
                .and_then(Value::as_str)
                .map(ToString::to_string);

            out.push(RawFeishuAttachment {
                file_token: file_token.to_string(),
                name,
                mime_type,
                size_bytes,
                sha256,
                download_url,
            });
        }
    }
    out
}

#[derive(Debug, Deserialize)]
struct TenantTokenResponse {
    code: i64,
    #[serde(default)]
    msg: String,
    tenant_access_token: Option<String>,
    #[serde(default)]
    expire: i64,
}

#[derive(Debug, Deserialize)]
struct FeishuApiEnvelope<T> {
    code: i64,
    #[serde(default)]
    msg: String,
    data: Option<T>,
}

#[derive(Debug, Deserialize)]
struct DocsPageData {
    #[serde(default)]
    items: Vec<DocEntry>,
    #[serde(default)]
    has_more: bool,
    #[serde(default)]
    page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DocEntry {
    document_id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default, alias = "update_time")]
    modified_ts: i64,
    #[serde(default)]
    origin_echo: Option<String>,
    #[serde(default)]
    attachments: Vec<RawFeishuAttachment>,
    #[serde(default)]
    metadata: Value,
}

#[derive(Debug, Deserialize)]
struct DrivePageData {
    #[serde(default, alias = "items")]
    files: Vec<DriveFileEntry>,
    #[serde(default)]
    has_more: bool,
    #[serde(default)]
    next_page_token: Option<String>,
    #[serde(default)]
    page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DriveFileEntry {
    token: String,
    #[serde(default)]
    name: String,
    #[serde(default, alias = "type")]
    file_type: String,
    #[serde(default)]
    mime_type: Option<String>,
    #[serde(default)]
    size_bytes: Option<u64>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default, alias = "modified_ts")]
    modified_time: i64,
    #[serde(default)]
    origin_echo: Option<String>,
    #[serde(default)]
    attachments: Vec<RawFeishuAttachment>,
    #[serde(default)]
    metadata: Value,
}

#[derive(Debug, Deserialize)]
struct BitablePageData {
    #[serde(default)]
    items: Vec<BitableRecordEntry>,
    #[serde(default)]
    has_more: bool,
    #[serde(default)]
    page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct BitableRecordEntry {
    record_id: String,
    #[serde(default)]
    fields: Map<String, Value>,
    #[serde(default)]
    record_url: Option<String>,
    #[serde(default, alias = "modified_ts")]
    last_modified_time: i64,
    #[serde(default)]
    origin_echo: Option<String>,
    #[serde(default)]
    attachments: Vec<RawFeishuAttachment>,
}

#[derive(Debug, Deserialize)]
struct ProjectPageData {
    #[serde(default)]
    items: Vec<ProjectWorkItemEntry>,
    #[serde(default)]
    has_more: bool,
    #[serde(default)]
    page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ProjectWorkItemEntry {
    work_item_id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default, alias = "modified_ts")]
    updated_at: i64,
    #[serde(default)]
    origin_echo: Option<String>,
    #[serde(default)]
    attachments: Vec<RawFeishuAttachment>,
    #[serde(default)]
    metadata: Value,
}

#[derive(Debug, Deserialize)]
struct CollaboratorPageData {
    #[serde(default)]
    items: Vec<FeishuCollaborator>,
    #[serde(default)]
    has_more: bool,
    #[serde(default)]
    page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WritebackRecordData {
    record: WritebackRecordBody,
}

#[derive(Debug, Deserialize)]
struct WritebackRecordBody {
    #[serde(default)]
    record_id: String,
    #[serde(default)]
    fields: Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_segment_validation_blocks_traversal_and_blanks() {
        assert!(validate_path_segment("app_token", "bascn_valid-123").is_ok());
        for bad in [
            "", "   ", "../etc", "a/b", "a\\b", "tok?x=1", "tok#frag", "a b",
        ] {
            assert!(
                validate_path_segment("app_token", bad).is_err(),
                "expected '{bad}' to be rejected"
            );
        }
    }
}
