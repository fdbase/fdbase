//! Outbound HMAC-SHA256 signed webhooks with replay protection, SSRF-safe HTTP delivery, and audit ledger.

use std::error::Error as StdError;
use std::fmt;
use std::str::FromStr;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use fdbase_proto::{AppError, OrgId, SecretId, SecretScopeType, SpaceId, UserId};
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::db::DbPool;
use crate::netsec;
use crate::vault::SecretStore;

/// HTTP header carrying the versioned HMAC-SHA256 webhook signature (`t=<ts>,v1=<hex>`).
pub const HEADER_SIGNATURE: &str = "X-FDBase-Signature";
/// HTTP header carrying the Unix timestamp (seconds) used when computing the signature.
pub const HEADER_TIMESTAMP: &str = "X-FDBase-Timestamp";
/// HTTP header carrying the unique event identifier for receiver idempotency.
pub const HEADER_EVENT_ID: &str = "X-FDBase-Event-Id";
/// HTTP header carrying the event type name.
pub const HEADER_EVENT_TYPE: &str = "X-FDBase-Event-Type";
/// Default maximum allowed timestamp skew (in seconds) for replay protection.
pub const DEFAULT_REPLAY_WINDOW_SECS: i64 = 300;
/// Default outbound webhook HTTP timeout (in seconds).
pub const DEFAULT_DELIVERY_TIMEOUT_SECS: u64 = 10;
/// Maximum number of response body bytes persisted in `webhook_deliveries.response_excerpt`.
pub const MAX_RESPONSE_EXCERPT_BYTES: usize = 512;

const SHA256_BLOCK_SIZE: usize = 64;
const HMAC_IPAD: u8 = 0x36;
const HMAC_OPAD: u8 = 0x5c;
const WEBHOOK_SECRET_NAME: &str = "webhook_signing_secret";

/// Computes RFC 2104 HMAC-SHA256 using `sha2::Sha256` with a 64-byte block size.
#[must_use]
pub fn hmac_sha256(secret: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; SHA256_BLOCK_SIZE];
    if secret.len() > SHA256_BLOCK_SIZE {
        let hashed = Sha256::digest(secret);
        key_block[..hashed.len()].copy_from_slice(&hashed);
    } else {
        key_block[..secret.len()].copy_from_slice(secret);
    }

    let mut ipad = [0u8; SHA256_BLOCK_SIZE];
    let mut opad = [0u8; SHA256_BLOCK_SIZE];
    for i in 0..SHA256_BLOCK_SIZE {
        ipad[i] = key_block[i] ^ HMAC_IPAD;
        opad[i] = key_block[i] ^ HMAC_OPAD;
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

/// Compares two byte slices in constant time with respect to their contents to resist timing attacks.
#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&lhs, &rhs) in a.iter().zip(b.iter()) {
        diff |= lhs ^ rhs;
    }
    diff == 0
}

fn build_signed_payload(timestamp: i64, body: &[u8]) -> Vec<u8> {
    let prefix = format!("{timestamp}.");
    let mut payload = Vec::with_capacity(prefix.len().saturating_add(body.len()));
    payload.extend_from_slice(prefix.as_bytes());
    payload.extend_from_slice(body);
    payload
}

/// Signs a webhook payload using `"{timestamp}.{body}"` and returns `"t={timestamp},v1={hex_hmac}"`.
#[must_use]
pub fn sign_webhook_payload(secret: &str, timestamp: i64, body: &[u8]) -> String {
    let signed_payload = build_signed_payload(timestamp, body);
    let mac = hmac_sha256(secret.as_bytes(), &signed_payload);
    format!("t={timestamp},v1={}", hex::encode(mac))
}

/// Verifies an incoming `X-FDBase-Signature` header (`t=<ts>,v1=<hex>`) against `secret`, `body`,
/// and the replay window `|now_ts - t| <= tolerance_secs`.
pub fn verify_webhook_signature(
    secret: &str,
    signature_header: &str,
    body: &[u8],
    now_ts: i64,
    tolerance_secs: i64,
) -> Result<(), AppError> {
    let mut parsed_ts: Option<i64> = None;
    let mut v1_candidates: Vec<&str> = Vec::new();

    for part in signature_header.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((key, value)) = trimmed.split_once('=') else {
            return Err(AppError::Unauthorized("invalid webhook signature".into()));
        };
        match key.trim() {
            "t" => {
                if parsed_ts.is_some() {
                    return Err(AppError::Unauthorized("invalid webhook signature".into()));
                }
                let ts = value
                    .trim()
                    .parse::<i64>()
                    .map_err(|_| AppError::Unauthorized("invalid webhook signature".into()))?;
                parsed_ts = Some(ts);
            }
            "v1" => {
                let sig = value.trim();
                if !sig.is_empty() {
                    v1_candidates.push(sig);
                }
            }
            _ => {}
        }
    }

    let Some(timestamp) = parsed_ts else {
        return Err(AppError::Unauthorized("invalid webhook signature".into()));
    };
    if v1_candidates.is_empty() {
        return Err(AppError::Unauthorized("invalid webhook signature".into()));
    }

    let max_drift = u64::try_from(tolerance_secs).map_err(|_| {
        AppError::Unauthorized("webhook signature timestamp outside replay window".into())
    })?;
    if now_ts.abs_diff(timestamp) > max_drift {
        return Err(AppError::Unauthorized(
            "webhook signature timestamp outside replay window".into(),
        ));
    }

    let signed_payload = build_signed_payload(timestamp, body);
    let expected_mac = hmac_sha256(secret.as_bytes(), &signed_payload);

    let mut matched = false;
    for candidate in v1_candidates {
        if let Ok(decoded) = hex::decode(candidate)
            && constant_time_eq(&decoded, &expected_mac)
        {
            matched = true;
        }
    }

    if !matched {
        return Err(AppError::Unauthorized("invalid webhook signature".into()));
    }

    Ok(())
}

/// Terminal audit status recorded for each outbound webhook delivery attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStatus {
    Delivered,
    Failed,
    BlockedSsrf,
}

impl DeliveryStatus {
    /// Returns the canonical snake_case database representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Delivered => "delivered",
            Self::Failed => "failed",
            Self::BlockedSsrf => "blocked_ssrf",
        }
    }
}

impl fmt::Display for DeliveryStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for DeliveryStatus {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "delivered" => Ok(Self::Delivered),
            "failed" => Ok(Self::Failed),
            "blocked_ssrf" => Ok(Self::BlockedSsrf),
            other => Err(AppError::BadRequest(format!(
                "invalid DeliveryStatus value '{other}'"
            ))),
        }
    }
}

/// Persisted outbound webhook subscription (never contains plaintext signing secret).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebhookEndpoint {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: Option<SpaceId>,
    pub name: String,
    pub url: String,
    pub secret_id: Option<SecretId>,
    pub events: Vec<String>,
    pub enabled: bool,
    pub allow_private: bool,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl WebhookEndpoint {
    /// Returns `true` when this endpoint subscribes to `event_type`.
    /// An empty event list or wildcard `"*"` matches all event types.
    #[must_use]
    pub fn subscribes_to(&self, event_type: &str) -> bool {
        if self.events.is_empty() {
            return true;
        }
        self.events
            .iter()
            .any(|ev| ev == "*" || ev.eq_ignore_ascii_case(event_type))
    }
}

/// Input parameters for registering a new outbound webhook endpoint.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateWebhookRequest {
    pub org_id: OrgId,
    pub space_id: Option<SpaceId>,
    pub name: String,
    pub url: String,
    pub secret: Option<String>,
    pub events: Vec<String>,
    pub enabled: bool,
    pub allow_private: bool,
    pub created_by: Option<UserId>,
}

impl fmt::Debug for CreateWebhookRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateWebhookRequest")
            .field("org_id", &self.org_id)
            .field("space_id", &self.space_id)
            .field("name", &self.name)
            .field("url", &self.url)
            .field("secret", &self.secret.as_ref().map(|_| "[REDACTED]"))
            .field("events", &self.events)
            .field("enabled", &self.enabled)
            .field("allow_private", &self.allow_private)
            .field("created_by", &self.created_by)
            .finish()
    }
}

/// Outbound domain event dispatched to matching webhook endpoints.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookEvent {
    pub event_id: String,
    pub event_type: String,
    pub payload: serde_json::Value,
}

impl WebhookEvent {
    /// Creates a new webhook event with a fresh UUID v4 `event_id`.
    #[must_use]
    pub fn new(event_type: impl Into<String>, payload: serde_json::Value) -> Self {
        Self {
            event_id: Uuid::new_v4().to_string(),
            event_type: event_type.into(),
            payload,
        }
    }
}

/// Immutable audit ledger entry persisted in `webhook_deliveries`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookDeliveryRecord {
    pub id: Uuid,
    pub endpoint_id: Uuid,
    pub org_id: OrgId,
    pub event_type: String,
    pub event_id: String,
    pub target_url: String,
    pub request_timestamp: i64,
    pub signature_header: String,
    pub payload: serde_json::Value,
    pub status: DeliveryStatus,
    pub http_status: Option<i32>,
    pub attempt: i32,
    pub latency_ms: i32,
    pub response_excerpt: Option<String>,
    pub error_message: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Manages signed webhook endpoints, SSRF-hardened outbound delivery, and auditable delivery logs.
#[derive(Debug, Clone)]
pub struct WebhookService {
    db: DbPool,
    secrets: SecretStore,
    public_http: reqwest::Client,
    private_http: reqwest::Client,
}

impl WebhookService {
    /// Creates a new `WebhookService` with the default 10-second delivery timeout and
    /// SSRF-protected `reqwest::Client` instances built via [`netsec::build_safe_http_client`].
    pub fn new(db: DbPool, secrets: SecretStore) -> Result<Self, AppError> {
        Self::with_timeout(
            db,
            secrets,
            Duration::from_secs(DEFAULT_DELIVERY_TIMEOUT_SECS),
        )
    }

    /// Creates a new `WebhookService` with a custom per-request delivery timeout.
    pub fn with_timeout(
        db: DbPool,
        secrets: SecretStore,
        timeout: Duration,
    ) -> Result<Self, AppError> {
        let public_http = netsec::build_safe_http_client(false, timeout)?;
        let private_http = netsec::build_safe_http_client(true, timeout)?;
        Ok(Self {
            db,
            secrets,
            public_http,
            private_http,
        })
    }

    /// Registers a new webhook endpoint after enforcing SSRF URL/DNS validation and encrypting
    /// any provided signing secret in `SecretStore`.
    pub async fn create_endpoint(
        &self,
        req: CreateWebhookRequest,
    ) -> Result<WebhookEndpoint, AppError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(AppError::BadRequest(
                "webhook endpoint name must not be empty".into(),
            ));
        }

        let validated_url = netsec::validate_outbound_url_with_dns(&req.url, req.allow_private)?;
        let normalized_url = validated_url.to_string();

        let endpoint_id = Uuid::new_v4();
        let secret_id = match req.secret {
            Some(raw_secret) => {
                if raw_secret.is_empty() {
                    return Err(AppError::BadRequest(
                        "webhook signing secret must not be empty".into(),
                    ));
                }
                let stored_id = self
                    .secrets
                    .upsert_secret(
                        req.org_id,
                        SecretScopeType::Org,
                        Some(endpoint_id),
                        WEBHOOK_SECRET_NAME,
                        raw_secret.as_bytes(),
                        req.created_by,
                    )
                    .await?;
                Some(stored_id)
            }
            None => None,
        };

        let events: Vec<String> = req
            .events
            .into_iter()
            .map(|e| e.trim().to_string())
            .filter(|e| !e.is_empty())
            .collect();
        let events_json = serde_json::to_value(&events).map_err(|err| {
            AppError::Internal(format!("failed to serialize webhook events: {err}"))
        })?;

        let row = sqlx::query(
            r#"
            INSERT INTO webhook_endpoints (
                id, org_id, space_id, name, url, secret_id, events_json, enabled, allow_private, created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING id, org_id, space_id, name, url, secret_id, events_json, enabled, allow_private, created_by, created_at, updated_at
            "#,
        )
        .bind(endpoint_id)
        .bind(req.org_id.as_uuid())
        .bind(req.space_id.map(|s| s.as_uuid()))
        .bind(name)
        .bind(&normalized_url)
        .bind(secret_id.map(|s| s.as_uuid()))
        .bind(events_json)
        .bind(req.enabled)
        .bind(req.allow_private)
        .bind(req.created_by.map(|u| u.as_uuid()))
        .fetch_one(self.db.pool())
        .await;

        let row = match row {
            Ok(row) => row,
            Err(err) => {
                if let Some(sid) = secret_id {
                    let _ = self.secrets.delete_secret(req.org_id, sid).await;
                }
                return Err(AppError::Internal(format!(
                    "failed to insert webhook endpoint: {err}"
                )));
            }
        };

        parse_endpoint_row(&row)
    }

    /// Lists all webhook endpoints belonging to `org_id`.
    pub async fn list_endpoints(&self, org_id: OrgId) -> Result<Vec<WebhookEndpoint>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, org_id, space_id, name, url, secret_id, events_json, enabled, allow_private, created_by, created_at, updated_at
            FROM webhook_endpoints
            WHERE org_id = $1
            ORDER BY created_at DESC
            "#,
        )
        .bind(org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list webhook endpoints: {err}")))?;

        rows.iter().map(parse_endpoint_row).collect()
    }

    /// Fetches a single webhook endpoint scoped to `org_id`.
    pub async fn get_endpoint(
        &self,
        org_id: OrgId,
        endpoint_id: Uuid,
    ) -> Result<WebhookEndpoint, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, org_id, space_id, name, url, secret_id, events_json, enabled, allow_private, created_by, created_at, updated_at
            FROM webhook_endpoints
            WHERE id = $1 AND org_id = $2
            "#,
        )
        .bind(endpoint_id)
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to query webhook endpoint: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("webhook endpoint '{endpoint_id}' not found")))?;

        parse_endpoint_row(&row)
    }

    /// Deletes a webhook endpoint scoped to `org_id` and cleans up its vault secret if present.
    /// Returns `true` if a row was deleted.
    pub async fn delete_endpoint(
        &self,
        org_id: OrgId,
        endpoint_id: Uuid,
    ) -> Result<bool, AppError> {
        let row = sqlx::query(
            "DELETE FROM webhook_endpoints WHERE id = $1 AND org_id = $2 RETURNING secret_id",
        )
        .bind(endpoint_id)
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to delete webhook endpoint: {err}")))?;

        let Some(row) = row else {
            return Ok(false);
        };

        let secret_id: Option<Uuid> = row
            .try_get("secret_id")
            .map_err(|err| AppError::Internal(format!("failed reading secret_id: {err}")))?;
        if let Some(sid) = secret_id {
            let _ = self
                .secrets
                .delete_secret(org_id, SecretId::from_uuid(sid))
                .await;
        }
        Ok(true)
    }

    /// Lists delivery audit records strictly scoped to `org_id` (optionally filtered by `endpoint_id`).
    pub async fn list_deliveries(
        &self,
        org_id: OrgId,
        endpoint_id: Option<Uuid>,
        limit: i64,
    ) -> Result<Vec<WebhookDeliveryRecord>, AppError> {
        let bounded_limit = limit.clamp(1, 500);
        let rows = match endpoint_id {
            Some(ep_id) => {
                sqlx::query(
                    r#"
                    SELECT id, endpoint_id, org_id, event_type, event_id, target_url,
                           request_timestamp, signature_header, payload_json, status,
                           http_status, attempt, latency_ms, response_excerpt, error_message, created_at
                    FROM webhook_deliveries
                    WHERE org_id = $1 AND endpoint_id = $2
                    ORDER BY created_at DESC
                    LIMIT $3
                    "#,
                )
                .bind(org_id.as_uuid())
                .bind(ep_id)
                .bind(bounded_limit)
                .fetch_all(self.db.pool())
                .await
            }
            None => {
                sqlx::query(
                    r#"
                    SELECT id, endpoint_id, org_id, event_type, event_id, target_url,
                           request_timestamp, signature_header, payload_json, status,
                           http_status, attempt, latency_ms, response_excerpt, error_message, created_at
                    FROM webhook_deliveries
                    WHERE org_id = $1
                    ORDER BY created_at DESC
                    LIMIT $2
                    "#,
                )
                .bind(org_id.as_uuid())
                .bind(bounded_limit)
                .fetch_all(self.db.pool())
                .await
            }
        }
        .map_err(|err| AppError::Internal(format!("failed to list webhook deliveries: {err}")))?;

        rows.iter().map(parse_delivery_row).collect()
    }

    /// Delivers `event` to a single `endpoint` with pre-flight SSRF validation, fail-closed
    /// secret decryption, hop-by-hop redirect SSRF protection, and audit logging.
    pub async fn deliver_to_endpoint(
        &self,
        endpoint: &WebhookEndpoint,
        event: &WebhookEvent,
    ) -> Result<WebhookDeliveryRecord, AppError> {
        let client = if endpoint.allow_private {
            &self.private_http
        } else {
            &self.public_http
        };
        self.deliver_with_client(endpoint, event, client, true)
            .await
    }

    /// Dispatches `event` to all enabled endpoints in `org_id` that subscribe to `event.event_type`.
    pub async fn dispatch_event(
        &self,
        org_id: OrgId,
        event: &WebhookEvent,
    ) -> Result<Vec<WebhookDeliveryRecord>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, org_id, space_id, name, url, secret_id, events_json, enabled, allow_private, created_by, created_at, updated_at
            FROM webhook_endpoints
            WHERE org_id = $1 AND enabled = TRUE
            ORDER BY created_at ASC
            "#,
        )
        .bind(org_id.as_uuid())
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to load enabled webhook endpoints: {err}")))?;

        let mut deliveries = Vec::new();
        for row in &rows {
            let endpoint = parse_endpoint_row(row)?;
            if endpoint.subscribes_to(&event.event_type) {
                let record = self.deliver_to_endpoint(&endpoint, event).await?;
                deliveries.push(record);
            }
        }
        Ok(deliveries)
    }

    async fn deliver_with_client(
        &self,
        endpoint: &WebhookEndpoint,
        event: &WebhookEvent,
        client: &reqwest::Client,
        enforce_preflight_ssrf: bool,
    ) -> Result<WebhookDeliveryRecord, AppError> {
        let timestamp = Utc::now().timestamp();
        let started = Instant::now();
        let body_bytes = serde_json::to_vec(&event.payload).map_err(|err| {
            AppError::Internal(format!("failed to serialize webhook payload: {err}"))
        })?;

        if enforce_preflight_ssrf
            && let Err(err) =
                netsec::validate_outbound_url_with_dns(&endpoint.url, endpoint.allow_private)
        {
            let latency_ms = elapsed_millis_i32(started);
            return self
                .record_delivery(NewDeliveryLog {
                    endpoint_id: endpoint.id,
                    org_id: endpoint.org_id,
                    event_type: &event.event_type,
                    event_id: &event.event_id,
                    target_url: &endpoint.url,
                    request_timestamp: timestamp,
                    signature_header: "",
                    payload: &event.payload,
                    status: DeliveryStatus::BlockedSsrf,
                    http_status: None,
                    attempt: 1,
                    latency_ms,
                    response_excerpt: None,
                    error_message: Some(err.to_string()),
                })
                .await;
        }

        let signature_header = match endpoint.secret_id {
            Some(secret_id) => match self
                .secrets
                .get_secret_plaintext(endpoint.org_id, secret_id)
                .await
            {
                Ok(secret_bytes) => match String::from_utf8(secret_bytes) {
                    Ok(secret_str) => sign_webhook_payload(&secret_str, timestamp, &body_bytes),
                    Err(err) => {
                        let latency_ms = elapsed_millis_i32(started);
                        return self
                            .record_delivery(NewDeliveryLog {
                                endpoint_id: endpoint.id,
                                org_id: endpoint.org_id,
                                event_type: &event.event_type,
                                event_id: &event.event_id,
                                target_url: &endpoint.url,
                                request_timestamp: timestamp,
                                signature_header: "",
                                payload: &event.payload,
                                status: DeliveryStatus::Failed,
                                http_status: None,
                                attempt: 1,
                                latency_ms,
                                response_excerpt: None,
                                error_message: Some(format!(
                                    "fail-closed: webhook signing secret is not valid UTF-8: {err}"
                                )),
                            })
                            .await;
                    }
                },
                Err(err) => {
                    let latency_ms = elapsed_millis_i32(started);
                    return self
                        .record_delivery(NewDeliveryLog {
                            endpoint_id: endpoint.id,
                            org_id: endpoint.org_id,
                            event_type: &event.event_type,
                            event_id: &event.event_id,
                            target_url: &endpoint.url,
                            request_timestamp: timestamp,
                            signature_header: "",
                            payload: &event.payload,
                            status: DeliveryStatus::Failed,
                            http_status: None,
                            attempt: 1,
                            latency_ms,
                            response_excerpt: None,
                            error_message: Some(format!(
                                "fail-closed: failed to decrypt webhook signing secret: {err}"
                            )),
                        })
                        .await;
                }
            },
            None => String::new(),
        };

        let headers = build_delivery_headers(event, timestamp, &signature_header)?;
        let send_result = client
            .post(&endpoint.url)
            .headers(headers)
            .body(body_bytes)
            .send()
            .await;

        let latency_ms = elapsed_millis_i32(started);
        match send_result {
            Ok(resp) => {
                let status_code = resp.status();
                let http_status = i32::from(status_code.as_u16());
                let resp_bytes = resp.bytes().await.unwrap_or_default();
                let response_excerpt = truncate_utf8_bytes(&resp_bytes, MAX_RESPONSE_EXCERPT_BYTES);

                let (status, error_message) = if status_code.is_success() {
                    (DeliveryStatus::Delivered, None)
                } else {
                    (
                        DeliveryStatus::Failed,
                        Some(format!("webhook endpoint returned HTTP {http_status}")),
                    )
                };

                self.record_delivery(NewDeliveryLog {
                    endpoint_id: endpoint.id,
                    org_id: endpoint.org_id,
                    event_type: &event.event_type,
                    event_id: &event.event_id,
                    target_url: &endpoint.url,
                    request_timestamp: timestamp,
                    signature_header: &signature_header,
                    payload: &event.payload,
                    status,
                    http_status: Some(http_status),
                    attempt: 1,
                    latency_ms,
                    response_excerpt,
                    error_message,
                })
                .await
            }
            Err(err) => {
                let (status, error_message) = if is_ssrf_redirect_error(&err) {
                    (
                        DeliveryStatus::BlockedSsrf,
                        Some(format!(
                            "ssrf redirect blocked: {}",
                            format_error_chain(&err)
                        )),
                    )
                } else {
                    (
                        DeliveryStatus::Failed,
                        Some(format!(
                            "webhook delivery failed: {}",
                            format_error_chain(&err)
                        )),
                    )
                };

                self.record_delivery(NewDeliveryLog {
                    endpoint_id: endpoint.id,
                    org_id: endpoint.org_id,
                    event_type: &event.event_type,
                    event_id: &event.event_id,
                    target_url: &endpoint.url,
                    request_timestamp: timestamp,
                    signature_header: &signature_header,
                    payload: &event.payload,
                    status,
                    http_status: None,
                    attempt: 1,
                    latency_ms,
                    response_excerpt: None,
                    error_message,
                })
                .await
            }
        }
    }

    async fn record_delivery(
        &self,
        entry: NewDeliveryLog<'_>,
    ) -> Result<WebhookDeliveryRecord, AppError> {
        let row = sqlx::query(
            r#"
            INSERT INTO webhook_deliveries (
                endpoint_id, org_id, event_type, event_id, target_url,
                request_timestamp, signature_header, payload_json, status,
                http_status, attempt, latency_ms, response_excerpt, error_message
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
            RETURNING id, endpoint_id, org_id, event_type, event_id, target_url,
                      request_timestamp, signature_header, payload_json, status,
                      http_status, attempt, latency_ms, response_excerpt, error_message, created_at
            "#,
        )
        .bind(entry.endpoint_id)
        .bind(entry.org_id.as_uuid())
        .bind(entry.event_type)
        .bind(entry.event_id)
        .bind(entry.target_url)
        .bind(entry.request_timestamp)
        .bind(entry.signature_header)
        .bind(entry.payload)
        .bind(entry.status.as_str())
        .bind(entry.http_status)
        .bind(entry.attempt)
        .bind(entry.latency_ms)
        .bind(entry.response_excerpt)
        .bind(entry.error_message)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to record webhook delivery: {err}")))?;

        parse_delivery_row(&row)
    }
}

struct NewDeliveryLog<'a> {
    endpoint_id: Uuid,
    org_id: OrgId,
    event_type: &'a str,
    event_id: &'a str,
    target_url: &'a str,
    request_timestamp: i64,
    signature_header: &'a str,
    payload: &'a serde_json::Value,
    status: DeliveryStatus,
    http_status: Option<i32>,
    attempt: i32,
    latency_ms: i32,
    response_excerpt: Option<String>,
    error_message: Option<String>,
}

fn build_delivery_headers(
    event: &WebhookEvent,
    timestamp: i64,
    signature_header: &str,
) -> Result<HeaderMap, AppError> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    insert_header(&mut headers, HEADER_TIMESTAMP, &timestamp.to_string())?;
    insert_header(&mut headers, HEADER_EVENT_ID, &event.event_id)?;
    insert_header(&mut headers, HEADER_EVENT_TYPE, &event.event_type)?;
    if !signature_header.is_empty() {
        insert_header(&mut headers, HEADER_SIGNATURE, signature_header)?;
    }

    Ok(headers)
}

fn insert_header(headers: &mut HeaderMap, name: &'static str, value: &str) -> Result<(), AppError> {
    let header_name = HeaderName::from_bytes(name.as_bytes()).map_err(|err| {
        AppError::Internal(format!("invalid webhook header name '{name}': {err}"))
    })?;
    let header_val = HeaderValue::from_str(value).map_err(|err| {
        AppError::BadRequest(format!("invalid webhook header value for '{name}': {err}"))
    })?;
    headers.insert(header_name, header_val);
    Ok(())
}

fn elapsed_millis_i32(started: Instant) -> i32 {
    i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX)
}

fn truncate_utf8_bytes(raw: &[u8], max_bytes: usize) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    let lossy = String::from_utf8_lossy(raw);
    if lossy.len() <= max_bytes {
        return Some(lossy.into_owned());
    }
    let mut end = max_bytes;
    while end > 0 && !lossy.is_char_boundary(end) {
        end -= 1;
    }
    Some(lossy[..end].to_string())
}

/// Detects whether a `reqwest::Error` was triggered by [`netsec::build_safe_redirect_policy`]
/// blocking an SSRF redirect target.
#[must_use]
pub fn is_ssrf_redirect_error(err: &reqwest::Error) -> bool {
    if !err.is_redirect() {
        return false;
    }
    let mut cursor: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(source) = cursor {
        if let Some(app_err) = source.downcast_ref::<AppError>()
            && matches!(app_err, AppError::Forbidden(_) | AppError::BadRequest(_))
        {
            return true;
        }
        let msg = source.to_string();
        if msg.contains("are blocked")
            || msg.contains("resolved to private")
            || msg.contains("unsupported URL scheme")
        {
            return true;
        }
        cursor = source.source();
    }
    false
}

fn format_error_chain(err: &dyn StdError) -> String {
    let mut parts = vec![err.to_string()];
    let mut cursor = err.source();
    while let Some(source) = cursor {
        let text = source.to_string();
        if parts.last().map(String::as_str) != Some(text.as_str()) {
            parts.push(text);
        }
        cursor = source.source();
    }
    parts.join(": ")
}

fn parse_endpoint_row(row: &sqlx::postgres::PgRow) -> Result<WebhookEndpoint, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::Internal(format!("failed reading webhook_endpoints.id: {err}")))?;
    let org_id: Uuid = row.try_get("org_id").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_endpoints.org_id: {err}"))
    })?;
    let space_id: Option<Uuid> = row.try_get("space_id").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_endpoints.space_id: {err}"))
    })?;
    let name: String = row.try_get("name").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_endpoints.name: {err}"))
    })?;
    let url: String = row.try_get("url").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_endpoints.url: {err}"))
    })?;
    let secret_id: Option<Uuid> = row.try_get("secret_id").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_endpoints.secret_id: {err}"))
    })?;
    let events_json: serde_json::Value = row.try_get("events_json").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_endpoints.events_json: {err}"
        ))
    })?;
    let events: Vec<String> = serde_json::from_value(events_json).map_err(|err| {
        AppError::Internal(format!(
            "failed decoding webhook_endpoints.events_json: {err}"
        ))
    })?;
    let enabled: bool = row.try_get("enabled").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_endpoints.enabled: {err}"))
    })?;
    let allow_private: bool = row.try_get("allow_private").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_endpoints.allow_private: {err}"
        ))
    })?;
    let created_by: Option<Uuid> = row.try_get("created_by").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_endpoints.created_by: {err}"
        ))
    })?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_endpoints.created_at: {err}"
        ))
    })?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_endpoints.updated_at: {err}"
        ))
    })?;

    Ok(WebhookEndpoint {
        id,
        org_id: OrgId::from_uuid(org_id),
        space_id: space_id.map(SpaceId::from_uuid),
        name,
        url,
        secret_id: secret_id.map(SecretId::from_uuid),
        events,
        enabled,
        allow_private,
        created_by: created_by.map(UserId::from_uuid),
        created_at,
        updated_at,
    })
}

fn parse_delivery_row(row: &sqlx::postgres::PgRow) -> Result<WebhookDeliveryRecord, AppError> {
    let id: Uuid = row.try_get("id").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_deliveries.id: {err}"))
    })?;
    let endpoint_id: Uuid = row.try_get("endpoint_id").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.endpoint_id: {err}"
        ))
    })?;
    let org_id: Uuid = row.try_get("org_id").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_deliveries.org_id: {err}"))
    })?;
    let event_type: String = row.try_get("event_type").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.event_type: {err}"
        ))
    })?;
    let event_id: String = row.try_get("event_id").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_deliveries.event_id: {err}"))
    })?;
    let target_url: String = row.try_get("target_url").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.target_url: {err}"
        ))
    })?;
    let request_timestamp: i64 = row.try_get("request_timestamp").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.request_timestamp: {err}"
        ))
    })?;
    let signature_header: String = row.try_get("signature_header").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.signature_header: {err}"
        ))
    })?;
    let payload: serde_json::Value = row.try_get("payload_json").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.payload_json: {err}"
        ))
    })?;
    let raw_status: String = row.try_get("status").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_deliveries.status: {err}"))
    })?;
    let status = raw_status.parse::<DeliveryStatus>()?;
    let http_status: Option<i32> = row.try_get("http_status").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.http_status: {err}"
        ))
    })?;
    let attempt: i32 = row.try_get("attempt").map_err(|err| {
        AppError::Internal(format!("failed reading webhook_deliveries.attempt: {err}"))
    })?;
    let latency_ms: i32 = row.try_get("latency_ms").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.latency_ms: {err}"
        ))
    })?;
    let response_excerpt: Option<String> = row.try_get("response_excerpt").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.response_excerpt: {err}"
        ))
    })?;
    let error_message: Option<String> = row.try_get("error_message").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.error_message: {err}"
        ))
    })?;
    let created_at: DateTime<Utc> = row.try_get("created_at").map_err(|err| {
        AppError::Internal(format!(
            "failed reading webhook_deliveries.created_at: {err}"
        ))
    })?;

    Ok(WebhookDeliveryRecord {
        id,
        endpoint_id,
        org_id: OrgId::from_uuid(org_id),
        event_type,
        event_id,
        target_url,
        request_timestamp,
        signature_header,
        payload,
        status,
        http_status,
        attempt,
        latency_ms,
        response_excerpt,
        error_message,
        created_at,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::path::PathBuf;

    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::vault::{MASTER_KEY_LEN, MasterVault};

    #[test]
    fn hmac_sha256_matches_rfc4231_official_vectors() {
        // RFC 4231 Test Case 1
        let key1 = [0x0bu8; 20];
        let data1 = b"Hi There";
        let mac1 = hmac_sha256(&key1, data1);
        assert_eq!(
            hex::encode(mac1),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );

        // RFC 4231 Test Case 2
        let key2 = b"Jefe";
        let data2 = b"what do ya want for nothing?";
        let mac2 = hmac_sha256(key2, data2);
        assert_eq!(
            hex::encode(mac2),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        // RFC 4231 Test Case 6 (key longer than 64-byte SHA-256 block size)
        let key6 = [0xaau8; 131];
        let data6 = b"Test Using Larger Than Block-Size Key - Hash Key First";
        let mac6 = hmac_sha256(&key6, data6);
        assert_eq!(
            hex::encode(mac6),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn constant_time_eq_handles_equal_different_and_length_mismatch() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn sign_and_verify_webhook_signature_enforces_integrity_and_replay_window()
    -> Result<(), Box<dyn std::error::Error>> {
        let secret = "whsec_fdbase_test_secret_123";
        let body = br#"{"event":"document.updated","id":"doc-42"}"#;
        let ts = 1_750_000_000_i64;

        let header = sign_webhook_payload(secret, ts, body);
        assert!(header.starts_with(&format!("t={ts},v1=")));

        // Exact timestamp and boundary timestamps inside 300s replay window succeed.
        verify_webhook_signature(secret, &header, body, ts, DEFAULT_REPLAY_WINDOW_SECS)?;
        verify_webhook_signature(
            secret,
            &header,
            body,
            ts + DEFAULT_REPLAY_WINDOW_SECS,
            DEFAULT_REPLAY_WINDOW_SECS,
        )?;
        verify_webhook_signature(
            secret,
            &header,
            body,
            ts - DEFAULT_REPLAY_WINDOW_SECS,
            DEFAULT_REPLAY_WINDOW_SECS,
        )?;

        // Tampered body must be rejected.
        let tampered_body = br#"{"event":"document.updated","id":"doc-99"}"#;
        let err = verify_webhook_signature(
            secret,
            &header,
            tampered_body,
            ts,
            DEFAULT_REPLAY_WINDOW_SECS,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::Unauthorized(ref m) if m == "invalid webhook signature"));

        // Wrong secret must be rejected.
        let err = verify_webhook_signature(
            "whsec_wrong_secret",
            &header,
            body,
            ts,
            DEFAULT_REPLAY_WINDOW_SECS,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::Unauthorized(ref m) if m == "invalid webhook signature"));

        // Expired timestamp (> 300s in the past) must be rejected.
        let err = verify_webhook_signature(
            secret,
            &header,
            body,
            ts + DEFAULT_REPLAY_WINDOW_SECS + 1,
            DEFAULT_REPLAY_WINDOW_SECS,
        )
        .unwrap_err();
        assert!(matches!(
            err,
            AppError::Unauthorized(ref m) if m == "webhook signature timestamp outside replay window"
        ));

        // Future timestamp drift (> 300s in the future) must be rejected.
        let err = verify_webhook_signature(
            secret,
            &header,
            body,
            ts - DEFAULT_REPLAY_WINDOW_SECS - 1,
            DEFAULT_REPLAY_WINDOW_SECS,
        )
        .unwrap_err();
        assert!(matches!(
            err,
            AppError::Unauthorized(ref m) if m == "webhook signature timestamp outside replay window"
        ));

        // Malformed headers must be rejected.
        assert!(matches!(
            verify_webhook_signature(secret, "malformed", body, ts, DEFAULT_REPLAY_WINDOW_SECS),
            Err(AppError::Unauthorized(_))
        ));
        assert!(matches!(
            verify_webhook_signature(
                secret,
                &format!("t={ts},v1=not_hex"),
                body,
                ts,
                DEFAULT_REPLAY_WINDOW_SECS
            ),
            Err(AppError::Unauthorized(_))
        ));

        Ok(())
    }

    #[tokio::test]
    async fn safe_http_client_blocks_302_redirect_to_cloud_metadata_ip()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = socket.read(&mut buf).await;
                let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        let client = netsec::build_safe_http_client(false, Duration::from_secs(5))?;
        let err = client
            .post(format!("http://{addr}/hook"))
            .body(r#"{"ping":true}"#)
            .send()
            .await
            .unwrap_err();
        let _ = server.await;

        assert!(err.is_redirect(), "expected redirect error, got: {err}");
        assert!(
            is_ssrf_redirect_error(&err),
            "expected SSRF redirect detection, got: {}",
            format_error_chain(&err)
        );
        Ok(())
    }

    struct CapturedRequest {
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> CapturedRequest {
        let mut raw = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut header_end = None;
        let mut content_length = 0usize;

        loop {
            let n = socket.read(&mut chunk).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&chunk[..n]);
            if header_end.is_none()
                && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
            {
                header_end = Some(pos + 4);
                let head = String::from_utf8_lossy(&raw[..pos]);
                for line in head.lines().skip(1) {
                    if let Some((k, v)) = line.split_once(':')
                        && k.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_length = v.trim().parse::<usize>().unwrap_or(0);
                    }
                }
            }
            if let Some(end) = header_end
                && raw.len() >= end + content_length
            {
                break;
            }
        }

        let end = header_end.unwrap_or(raw.len());
        let head = String::from_utf8_lossy(&raw[..end]);
        let mut headers = HashMap::new();
        for line in head.lines().skip(1) {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let body = if end <= raw.len() {
            raw[end..].to_vec()
        } else {
            Vec::new()
        };
        CapturedRequest { headers, body }
    }

    async fn setup_pg_test_org(db: &DbPool) -> Result<OrgId, Box<dyn std::error::Error>> {
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        db.run_migrations(&migrations_dir, "0.1.0").await?;

        let org_id = OrgId::new();
        let slug = format!("test-webhooks-{}", Uuid::new_v4().simple());
        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(&slug)
            .bind("Webhook Test Org")
            .execute(db.pool())
            .await?;
        Ok(org_id)
    }

    async fn cleanup_pg_test_org(db: &DbPool, org_id: OrgId) {
        let _ = sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await;
    }

    #[tokio::test]
    async fn pg17_ssrf_blocks_create_endpoint_and_audits_direct_deliver_as_blocked_ssrf()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = crate::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let org_id = setup_pg_test_org(&db).await?;
        let secrets = SecretStore::new(db.clone(), MasterVault::from_bytes([0x51; MASTER_KEY_LEN]));
        let svc = WebhookService::new(db.clone(), secrets)?;

        // 1) create_endpoint must reject private/loopback/metadata URLs when allow_private = false.
        for blocked_url in [
            "http://127.0.0.1:9/hook",
            "http://169.254.169.254/latest/meta-data/",
            "http://service.internal/webhook",
            "http://printer.local/hook",
        ] {
            let res = svc
                .create_endpoint(CreateWebhookRequest {
                    org_id,
                    space_id: None,
                    name: "Blocked Hook".into(),
                    url: blocked_url.into(),
                    secret: Some("whsec_never_stored".into()),
                    events: vec!["*".into()],
                    enabled: true,
                    allow_private: false,
                    created_by: None,
                })
                .await;
            assert!(
                matches!(res, Err(AppError::Forbidden(_))),
                "expected Forbidden for '{blocked_url}', got: {res:?}"
            );
        }

        // 2) IMDS/link-local is unconditionally blocked even when allow_private = true.
        let imds_even_private = svc
            .create_endpoint(CreateWebhookRequest {
                org_id,
                space_id: None,
                name: "IMDS Even Private".into(),
                url: "http://169.254.169.254/latest/meta-data/".into(),
                secret: Some("whsec_never_stored".into()),
                events: vec!["doc.created".into()],
                enabled: true,
                allow_private: true,
                created_by: None,
            })
            .await;
        assert!(
            matches!(imds_even_private, Err(AppError::Forbidden(_))),
            "IMDS must remain blocked even with allow_private = true, got: {imds_even_private:?}"
        );

        // 3) Create an RFC1918 endpoint with allow_private = true, then simulate post-creation
        //    DB URL tampering to IMDS and policy tightening, verifying deliver_to_endpoint audits BlockedSsrf.
        let mut endpoint = svc
            .create_endpoint(CreateWebhookRequest {
                org_id,
                space_id: None,
                name: "Metadata Tampered Hook".into(),
                url: "http://10.0.0.42/internal-hook".into(),
                secret: Some("whsec_test_ssrf".into()),
                events: vec!["doc.created".into()],
                enabled: true,
                allow_private: true,
                created_by: None,
            })
            .await?;
        endpoint.url = "http://169.254.169.254/latest/meta-data/".into();
        endpoint.allow_private = false;

        let event = WebhookEvent::new("doc.created", json!({"doc_id": "d-1"}));
        let record = svc.deliver_to_endpoint(&endpoint, &event).await?;
        assert_eq!(record.status, DeliveryStatus::BlockedSsrf);
        assert_eq!(record.http_status, None);
        assert!(record.signature_header.is_empty());
        assert!(
            record
                .error_message
                .as_deref()
                .unwrap_or_default()
                .contains("169.254.169.254")
        );

        let deliveries = svc.list_deliveries(org_id, Some(endpoint.id), 20).await?;
        assert_eq!(deliveries.len(), 1);
        assert_eq!(deliveries[0].status, DeliveryStatus::BlockedSsrf);

        cleanup_pg_test_org(&db, org_id).await;
        Ok(())
    }

    #[tokio::test]
    async fn pg17_signed_delivery_verifies_end_to_end_and_fails_closed_on_secret_decrypt_error()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = crate::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let org_id = setup_pg_test_org(&db).await?;
        let secrets = SecretStore::new(db.clone(), MasterVault::from_bytes([0x62; MASTER_KEY_LEN]));
        let svc = WebhookService::new(db.clone(), secrets)?;

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = read_http_request(&mut socket).await;
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}";
            let _ = socket.write_all(resp.as_bytes()).await;
            let _ = socket.shutdown().await;
            req
        });

        let signing_secret = "whsec_live_roundtrip_secret_987";
        let endpoint = svc
            .create_endpoint(CreateWebhookRequest {
                org_id,
                space_id: None,
                name: "Local Receiver".into(),
                url: format!("http://{addr}/webhook"),
                secret: Some(signing_secret.into()),
                events: vec!["table.row.created".into()],
                enabled: true,
                allow_private: true,
                created_by: None,
            })
            .await?;
        assert!(endpoint.secret_id.is_some());

        // Verify org isolation on list_endpoints.
        let listed = svc.list_endpoints(org_id).await?;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, endpoint.id);
        let other_org_endpoints = svc.list_endpoints(OrgId::new()).await?;
        assert!(other_org_endpoints.is_empty());

        let event = WebhookEvent::new(
            "table.row.created",
            json!({"table_id": "tbl_1", "row_id": "row_7"}),
        );
        let records = svc.dispatch_event(org_id, &event).await?;
        assert_eq!(records.len(), 1);
        let delivery = &records[0];
        assert_eq!(delivery.status, DeliveryStatus::Delivered);
        assert_eq!(delivery.http_status, Some(200));
        assert_eq!(delivery.response_excerpt.as_deref(), Some("{\"ok\":true}"));

        // Receiver verifies X-FDBase-Signature with verify_webhook_signature.
        let captured = server.await?;
        let sig_header = captured
            .headers
            .get(&HEADER_SIGNATURE.to_ascii_lowercase())
            .cloned()
            .unwrap_or_default();
        let event_id_header = captured
            .headers
            .get(&HEADER_EVENT_ID.to_ascii_lowercase())
            .cloned()
            .unwrap_or_default();
        let event_type_header = captured
            .headers
            .get(&HEADER_EVENT_TYPE.to_ascii_lowercase())
            .cloned()
            .unwrap_or_default();
        assert_eq!(event_id_header, event.event_id);
        assert_eq!(event_type_header, "table.row.created");
        verify_webhook_signature(
            signing_secret,
            &sig_header,
            &captured.body,
            Utc::now().timestamp(),
            DEFAULT_REPLAY_WINDOW_SECS,
        )?;

        // Fail-closed test: wrong MasterVault key cannot decrypt secret -> must fail without sending.
        let bad_secrets =
            SecretStore::new(db.clone(), MasterVault::from_bytes([0x99; MASTER_KEY_LEN]));
        let bad_svc = WebhookService::new(db.clone(), bad_secrets)?;
        let fail_event = WebhookEvent::new("table.row.created", json!({"row_id": "row_8"}));
        let fail_record = bad_svc.deliver_to_endpoint(&endpoint, &fail_event).await?;
        assert_eq!(fail_record.status, DeliveryStatus::Failed);
        assert_eq!(fail_record.http_status, None);
        assert!(fail_record.signature_header.is_empty());
        assert!(
            fail_record
                .error_message
                .as_deref()
                .unwrap_or_default()
                .contains("fail-closed")
        );

        // Delete endpoint and verify cleanup.
        assert!(svc.delete_endpoint(org_id, endpoint.id).await?);
        assert!(!svc.delete_endpoint(org_id, endpoint.id).await?);

        cleanup_pg_test_org(&db, org_id).await;
        Ok(())
    }

    #[tokio::test]
    async fn pg17_redirect_to_metadata_ip_is_blocked_and_logged_as_blocked_ssrf()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = crate::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let org_id = setup_pg_test_org(&db).await?;
        let secrets = SecretStore::new(db.clone(), MasterVault::from_bytes([0x73; MASTER_KEY_LEN]));
        let svc = WebhookService::new(db.clone(), secrets)?;

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = socket.read(&mut buf).await;
                let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        let endpoint = svc
            .create_endpoint(CreateWebhookRequest {
                org_id,
                space_id: None,
                name: "Redirect SSRF Probe".into(),
                url: format!("http://{addr}/start"),
                secret: Some("whsec_redirect_probe".into()),
                events: vec!["*".into()],
                enabled: true,
                allow_private: true,
                created_by: None,
            })
            .await?;

        // Deliver through the public_http client (allow_private = false redirect policy)
        // bypassing only the initial preflight so the local 302 responder can be reached
        // and the hop-by-hop redirect guard is exercised end-to-end against PG17 audit storage.
        let event = WebhookEvent::new("probe.redirect", json!({"probe": 1}));
        let record = svc
            .deliver_with_client(&endpoint, &event, &svc.public_http, false)
            .await?;
        let _ = server.await;

        assert_eq!(record.status, DeliveryStatus::BlockedSsrf);
        assert_eq!(record.http_status, None);
        let err_msg = record.error_message.as_deref().unwrap_or_default();
        assert!(
            err_msg.contains("ssrf redirect blocked"),
            "expected ssrf redirect blocked message, got: {err_msg}"
        );

        let deliveries = svc.list_deliveries(org_id, Some(endpoint.id), 10).await?;
        assert_eq!(deliveries.len(), 1);
        assert_eq!(deliveries[0].status, DeliveryStatus::BlockedSsrf);

        cleanup_pg_test_org(&db, org_id).await;
        Ok(())
    }
}
