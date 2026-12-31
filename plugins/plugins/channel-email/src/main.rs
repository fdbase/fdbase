//! FDBase pure-Rust IMAP/SMTP threaded email and archive channel sidecar.

mod archive;
mod protocol_io;
mod threading;

use std::collections::HashMap;
use std::env;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use fdbase_plugin_sdk::{
    ManifestV2, SdkError, ToolDescriptor, ToolRiskLevel, WireChannelAck, WireChannelInboundParams,
    WireChannelOutboundParams, WireClient, WireClientConfig, WireHandle, WireHttpInvokeParams,
    WireHttpInvokeResult, WireToolInvokeParams, WireToolResultParams,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use crate::archive::{
    ArchiveConfig, ArchiveError, ArchiveSearchQuery, ArchivedEmail, DEFAULT_MAX_ATTACHMENT_BYTES,
    EmailArchiveStore, EmailDirection,
};
use crate::protocol_io::{
    DEFAULT_IO_TIMEOUT, DEFAULT_MAX_MESSAGE_BYTES, ImapClient, ImapConfig, OutboundEmail,
    SmtpClient, SmtpConfig, build_rfc5322_message,
};
use crate::threading::extract_bare_email;

const EMBEDDED_MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");
const PLUGIN_CHANNEL_NAME: &str = "channel-email";

/// Runtime configuration loaded from `EMAIL_*` environment variables.
#[derive(Debug, Clone)]
struct EmailRuntimeConfig {
    plugin_id: String,
    version: String,
    imap: Option<ImapConfig>,
    smtp: Option<SmtpConfig>,
    archive: ArchiveConfig,
    webhook_secret: Option<String>,
}

impl EmailRuntimeConfig {
    fn from_env() -> Self {
        let plugin_id =
            env::var("FDBASE_PLUGIN_ID").unwrap_or_else(|_| PLUGIN_CHANNEL_NAME.to_string());
        let version = env::var("FDBASE_PLUGIN_VERSION").unwrap_or_else(|_| "0.1.0".to_string());
        let timeout = env::var("EMAIL_TIMEOUT_SEC")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&s| s > 0)
            .map_or(DEFAULT_IO_TIMEOUT, Duration::from_secs);

        let max_attachment_bytes = env::var("EMAIL_MAX_ATTACHMENT_BYTES")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&b| b > 0)
            .unwrap_or(DEFAULT_MAX_ATTACHMENT_BYTES);

        let imap = env::var("EMAIL_IMAP_HOST")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(|host| {
                let mut cfg = ImapConfig::new(
                    host,
                    env::var("EMAIL_IMAP_PORT")
                        .ok()
                        .and_then(|v| v.parse::<u16>().ok())
                        .unwrap_or(143),
                    env::var("EMAIL_IMAP_USER").unwrap_or_default(),
                    env::var("EMAIL_IMAP_PASS").unwrap_or_default(),
                );
                if let Ok(mb) = env::var("EMAIL_IMAP_MAILBOX")
                    && !mb.trim().is_empty()
                {
                    cfg.mailbox = mb;
                }
                cfg.timeout = timeout;
                cfg.max_message_bytes = DEFAULT_MAX_MESSAGE_BYTES;
                cfg
            });

        let smtp = env::var("EMAIL_SMTP_HOST")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(|host| {
                let username = env::var("EMAIL_SMTP_USER")
                    .ok()
                    .filter(|s| !s.trim().is_empty());
                let password = env::var("EMAIL_SMTP_PASS")
                    .ok()
                    .filter(|s| !s.trim().is_empty());
                let from_address = env::var("EMAIL_SMTP_FROM")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| username.clone())
                    .unwrap_or_else(|| "noreply@localhost".to_string());
                let mut cfg = SmtpConfig::new(
                    host,
                    env::var("EMAIL_SMTP_PORT")
                        .ok()
                        .and_then(|v| v.parse::<u16>().ok())
                        .unwrap_or(587),
                    from_address,
                );
                if let Ok(ehlo) = env::var("EMAIL_SMTP_EHLO")
                    && !ehlo.trim().is_empty()
                {
                    cfg.ehlo_domain = ehlo;
                }
                cfg.username = username;
                cfg.password = password;
                cfg.timeout = timeout;
                cfg
            });

        let index_path = env::var("EMAIL_ARCHIVE_INDEX_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        let cas_dir = env::var("EMAIL_ARCHIVE_CAS_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        let webhook_secret = env::var("EMAIL_WEBHOOK_SECRET")
            .ok()
            .filter(|s| !s.trim().is_empty());

        Self {
            plugin_id,
            version,
            imap,
            smtp,
            archive: ArchiveConfig {
                max_attachment_bytes,
                index_path,
                cas_dir,
            },
            webhook_secret,
        }
    }
}

/// Shared runtime state injected into Wire v2 tool, HTTP, and outbound channel handlers.
#[derive(Clone)]
struct AppState {
    config: Arc<EmailRuntimeConfig>,
    archive: Arc<RwLock<EmailArchiveStore>>,
    wire_handle: Arc<RwLock<Option<WireHandle>>>,
}

impl AppState {
    fn new(config: EmailRuntimeConfig) -> Result<Self, ArchiveError> {
        let store = EmailArchiveStore::open(config.archive.clone())?;
        Ok(Self {
            config: Arc::new(config),
            archive: Arc::new(RwLock::new(store)),
            wire_handle: Arc::new(RwLock::new(None)),
        })
    }

    async fn set_wire_handle(&self, handle: WireHandle) {
        let mut guard = self.wire_handle.write().await;
        *guard = Some(handle);
    }

    async fn forward_to_host_if_connected(&self, archived: &ArchivedEmail) -> bool {
        let maybe_handle = {
            let guard = self.wire_handle.read().await;
            guard.clone()
        };
        let Some(handle) = maybe_handle else {
            return false;
        };

        let params = WireChannelInboundParams {
            channel: PLUGIN_CHANNEL_NAME.to_string(),
            conversation_ref: archived.thread_id.clone(),
            sender_id: extract_bare_email(&archived.from),
            sender_name: Some(archived.from.clone()),
            text: if archived.subject.is_empty() {
                archived.body_text.clone()
            } else {
                format!("[{}] {}", archived.subject, archived.body_text)
            },
            depth: 0,
            metadata: json!({
                "archive_id": archived.archive_id,
                "message_id": archived.message_id,
                "thread_id": archived.thread_id,
                "root_message_id": archived.root_message_id,
                "parent_message_id": archived.parent_message_id,
                "subject": archived.subject,
                "from": archived.from,
                "to": archived.to,
                "attachments": archived.attachments,
            }),
        };

        match handle.send_channel_inbound(params).await {
            Ok(ack) => ack.ok,
            Err(err) => {
                tracing::warn!(error = %err, message_id = %archived.message_id, "failed forwarding email inbound to host");
                false
            }
        }
    }
}

fn load_embedded_manifest() -> Result<ManifestV2, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(EMBEDDED_MANIFEST_JSON)
        .map_err(|err| SdkError::InvalidManifest(format!("parse embedded manifest: {err}")))?;
    manifest.validate()?;
    Ok(manifest)
}

fn tool_descriptors(module_id: &str) -> (ToolDescriptor, ToolDescriptor, ToolDescriptor) {
    let email_send = ToolDescriptor {
        name: "email_send".to_string(),
        module_id: module_id.to_string(),
        description:
            "Send an outbound RFC 5322 email via SMTP with threading headers and archive the sent copy."
                .to_string(),
        risk_level: ToolRiskLevel::WriteRequiresApproval,
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "to": {
                    "oneOf": [
                        { "type": "string" },
                        { "type": "array", "items": { "type": "string" }, "minItems": 1 }
                    ]
                },
                "cc": { "type": "array", "items": { "type": "string" } },
                "from": { "type": "string" },
                "subject": { "type": "string" },
                "body": { "type": "string" },
                "in_reply_to": { "type": "string" },
                "references": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["to", "subject", "body"]
        }),
    };

    let email_fetch_inbox = ToolDescriptor {
        name: "email_fetch_inbox".to_string(),
        module_id: module_id.to_string(),
        description:
            "Fetch recent RFC 5322 emails from IMAP INBOX, merge threads, and archive with SHA-256 CAS attachment metadata."
                .to_string(),
        risk_level: ToolRiskLevel::ReadOnly,
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "mailbox": { "type": "string" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                "forward_inbound": { "type": "boolean" }
            }
        }),
    };

    let email_archive_search = ToolDescriptor {
        name: "email_archive_search".to_string(),
        module_id: module_id.to_string(),
        description:
            "Search archived emails across subject, sender, body text, and deterministic thread IDs."
                .to_string(),
        risk_level: ToolRiskLevel::ReadOnly,
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" },
                "thread_id": { "type": "string" },
                "sender": { "type": "string" },
                "subject": { "type": "string" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
            }
        }),
    };

    (email_send, email_fetch_inbox, email_archive_search)
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum StringOrVec {
    Single(String),
    Multiple(Vec<String>),
}

impl StringOrVec {
    fn into_vec(self) -> Vec<String> {
        match self {
            Self::Single(s) => s
                .split(',')
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(String::from)
                .collect(),
            Self::Multiple(list) => list
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct EmailSendArgs {
    to: StringOrVec,
    #[serde(default)]
    cc: Vec<String>,
    #[serde(default)]
    from: Option<String>,
    subject: String,
    body: String,
    #[serde(default)]
    in_reply_to: Option<String>,
    #[serde(default)]
    references: Vec<String>,
}

#[derive(Debug, Deserialize, Default)]
struct EmailFetchArgs {
    #[serde(default)]
    mailbox: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    forward_inbound: bool,
}

#[derive(Debug, Deserialize)]
struct InboundWebhookJson {
    #[serde(default)]
    raw_rfc5322: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<StringOrVec>,
    #[serde(default)]
    cc: Vec<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    message_id: Option<String>,
    #[serde(default)]
    in_reply_to: Option<String>,
    #[serde(default)]
    references: Vec<String>,
}

async fn handle_email_send(
    state: AppState,
    params: WireToolInvokeParams,
) -> Result<WireToolResultParams, SdkError> {
    let args: EmailSendArgs = serde_json::from_value(params.arguments)
        .map_err(|err| SdkError::Protocol(format!("invalid email_send arguments: {err}")))?;

    let Some(ref smtp_cfg) = state.config.smtp else {
        return Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: "SMTP is not configured (set EMAIL_SMTP_HOST)".to_string(),
            result_json: json!({ "error": "smtp_not_configured" }),
        });
    };

    let to_list = args.to.into_vec();
    let outbound = OutboundEmail {
        from: args.from,
        to: to_list.clone(),
        cc: args.cc,
        subject: args.subject,
        body_text: args.body,
        in_reply_to: args.in_reply_to,
        references: args.references,
        message_id: None,
    };

    let smtp = SmtpClient::new(smtp_cfg.clone());
    match smtp.send(&outbound).await {
        Ok(receipt) => {
            let archived = {
                let mut guard = state.archive.write().await;
                guard
                    .ingest_raw_rfc5322(&receipt.raw_rfc5322, EmailDirection::Outbound)
                    .map_err(|err| SdkError::Protocol(format!("archive outbound email: {err}")))?
            };
            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary: format!(
                    "Sent email {} to {} (thread {})",
                    receipt.message_id,
                    to_list.join(", "),
                    archived.thread_id
                ),
                result_json: json!({
                    "message_id": receipt.message_id,
                    "archive_id": archived.archive_id,
                    "thread_id": archived.thread_id,
                    "root_message_id": archived.root_message_id,
                    "recipients": to_list,
                    "server_response": receipt.server_response,
                }),
            })
        }
        Err(err) => Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: format!("Failed to send email: {err}"),
            result_json: json!({ "error": err.to_string() }),
        }),
    }
}

async fn handle_email_fetch_inbox(
    state: AppState,
    params: WireToolInvokeParams,
) -> Result<WireToolResultParams, SdkError> {
    let args: EmailFetchArgs = if params.arguments.is_null() {
        EmailFetchArgs::default()
    } else {
        serde_json::from_value(params.arguments).map_err(|err| {
            SdkError::Protocol(format!("invalid email_fetch_inbox arguments: {err}"))
        })?
    };

    let Some(ref imap_cfg) = state.config.imap else {
        return Ok(WireToolResultParams {
            tool_name: Some(params.tool_name),
            ok: false,
            summary: "IMAP is not configured (set EMAIL_IMAP_HOST)".to_string(),
            result_json: json!({ "error": "imap_not_configured" }),
        });
    };

    let limit = args.limit.unwrap_or(20).clamp(1, 100);
    let imap = ImapClient::new(imap_cfg.clone());
    let fetched = match imap.fetch_inbox(args.mailbox.as_deref(), limit).await {
        Ok(msgs) => msgs,
        Err(err) => {
            return Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: false,
                summary: format!("Failed to fetch IMAP inbox: {err}"),
                result_json: json!({ "error": err.to_string() }),
            });
        }
    };

    let fetched_count = fetched.len();
    let mut archived_records = Vec::new();
    let mut rejected = Vec::new();

    {
        let mut guard = state.archive.write().await;
        for msg in fetched {
            match guard.ingest_raw_rfc5322(&msg.raw_rfc822, EmailDirection::Inbound) {
                Ok(rec) => archived_records.push(rec),
                Err(err) => rejected.push(json!({
                    "seq": msg.seq,
                    "error": err.to_string(),
                })),
            }
        }
    }

    let mut forwarded_count = 0usize;
    if args.forward_inbound {
        for rec in &archived_records {
            if state.forward_to_host_if_connected(rec).await {
                forwarded_count += 1;
            }
        }
    }

    let summaries: Vec<Value> = archived_records
        .iter()
        .map(archived_email_to_json)
        .collect();

    Ok(WireToolResultParams {
        tool_name: Some(params.tool_name),
        ok: true,
        summary: format!(
            "Fetched {fetched_count} email(s), archived {}, rejected {}",
            archived_records.len(),
            rejected.len()
        ),
        result_json: json!({
            "fetched_count": fetched_count,
            "archived_count": archived_records.len(),
            "forwarded_count": forwarded_count,
            "rejected": rejected,
            "messages": summaries,
        }),
    })
}

async fn handle_email_archive_search(
    state: AppState,
    params: WireToolInvokeParams,
) -> Result<WireToolResultParams, SdkError> {
    let query: ArchiveSearchQuery = if params.arguments.is_null() {
        ArchiveSearchQuery::default()
    } else {
        serde_json::from_value(params.arguments).map_err(|err| {
            SdkError::Protocol(format!("invalid email_archive_search arguments: {err}"))
        })?
    };

    let results = {
        let guard = state.archive.read().await;
        guard.search(&query)
    };

    let items: Vec<Value> = results.iter().map(archived_email_to_json).collect();
    Ok(WireToolResultParams {
        tool_name: Some(params.tool_name),
        ok: true,
        summary: format!("Found {} archived email(s)", items.len()),
        result_json: json!({
            "total": items.len(),
            "results": items,
        }),
    })
}

async fn handle_http(
    state: AppState,
    req: WireHttpInvokeParams,
) -> Result<WireHttpInvokeResult, SdkError> {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/healthz") => {
            let count = state.archive.read().await.len();
            Ok(WireHttpInvokeResult {
                status: 200,
                headers,
                body: json!({
                    "ok": true,
                    "plugin": state.config.plugin_id,
                    "archived_count": count,
                })
                .to_string(),
            })
        }
        ("POST", "/webhook/email/inbound") => {
            if let Some(ref expected_secret) = state.config.webhook_secret {
                let provided =
                    header_case_insensitive(&req.headers, "x-email-webhook-secret").unwrap_or("");
                if !constant_time_eq(provided.as_bytes(), expected_secret.as_bytes()) {
                    return Ok(WireHttpInvokeResult {
                        status: 401,
                        headers,
                        body: json!({ "error": "invalid webhook secret" }).to_string(),
                    });
                }
            }

            let Some(body_str) = req.body.as_deref().filter(|s| !s.trim().is_empty()) else {
                return Ok(WireHttpInvokeResult {
                    status: 400,
                    headers,
                    body: json!({ "error": "empty inbound email body" }).to_string(),
                });
            };

            let raw_bytes = match extract_webhook_rfc5322_bytes(&req.headers, body_str) {
                Ok(bytes) => bytes,
                Err(msg) => {
                    return Ok(WireHttpInvokeResult {
                        status: 400,
                        headers,
                        body: json!({ "error": msg }).to_string(),
                    });
                }
            };

            let archived = {
                let mut guard = state.archive.write().await;
                match guard.ingest_raw_rfc5322(&raw_bytes, EmailDirection::Inbound) {
                    Ok(rec) => rec,
                    Err(ArchiveError::AttachmentTooLarge {
                        filename,
                        byte_len,
                        max_bytes,
                    }) => {
                        return Ok(WireHttpInvokeResult {
                            status: 413,
                            headers,
                            body: json!({
                                "error": "attachment_too_large",
                                "filename": filename,
                                "byte_len": byte_len,
                                "max_bytes": max_bytes,
                            })
                            .to_string(),
                        });
                    }
                    Err(err) => {
                        return Ok(WireHttpInvokeResult {
                            status: 400,
                            headers,
                            body: json!({ "error": err.to_string() }).to_string(),
                        });
                    }
                }
            };

            let forwarded = state.forward_to_host_if_connected(&archived).await;
            Ok(WireHttpInvokeResult {
                status: 200,
                headers,
                body: json!({
                    "ok": true,
                    "forwarded": forwarded,
                    "email": archived_email_to_json(&archived),
                })
                .to_string(),
            })
        }
        _ => Ok(WireHttpInvokeResult {
            status: 404,
            headers,
            body: json!({ "error": "not found" }).to_string(),
        }),
    }
}

async fn handle_channel_outbound(
    state: AppState,
    msg: WireChannelOutboundParams,
) -> Result<WireChannelAck, SdkError> {
    let Some(ref smtp_cfg) = state.config.smtp else {
        return Ok(WireChannelAck {
            ok: false,
            message_id: None,
            error: Some("SMTP is not configured (set EMAIL_SMTP_HOST)".to_string()),
        });
    };

    // Resolve recipient, subject, and RFC 5322 threading headers from metadata or archived thread.
    let thread_history = {
        let guard = state.archive.read().await;
        guard.list_thread(&msg.conversation_ref)
    };

    let meta_to = msg.metadata.get("to").and_then(|v| {
        serde_json::from_value::<StringOrVec>(v.clone())
            .ok()
            .map(StringOrVec::into_vec)
    });

    let to_recipients = match meta_to {
        Some(list) if !list.is_empty() => list,
        _ => thread_history
            .iter()
            .rev()
            .find(|e| e.direction == EmailDirection::Inbound && !e.from.trim().is_empty())
            .or_else(|| thread_history.last())
            .map(|e| vec![extract_bare_email(&e.from)])
            .unwrap_or_default(),
    };

    if to_recipients.is_empty() {
        return Ok(WireChannelAck {
            ok: false,
            message_id: None,
            error: Some(format!(
                "unable to resolve email recipient for conversation_ref '{}'",
                msg.conversation_ref
            )),
        });
    }

    let subject = msg
        .metadata
        .get("subject")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            thread_history.last().map(|last| {
                if last.subject.to_ascii_lowercase().starts_with("re:") {
                    last.subject.clone()
                } else if last.subject.is_empty() {
                    "Re: FDBase Notification".to_string()
                } else {
                    format!("Re: {}", last.subject)
                }
            })
        })
        .unwrap_or_else(|| "FDBase Notification".to_string());

    let in_reply_to = msg
        .reply_to
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| thread_history.last().map(|last| last.message_id.clone()));

    let mut references: Vec<String> = Vec::new();
    if let Some(meta_refs) = msg.metadata.get("references").and_then(Value::as_array) {
        for item in meta_refs {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                references.push(s.to_string());
            }
        }
    }
    if references.is_empty()
        && let Some(last) = thread_history.last()
    {
        references.push(last.root_message_id.clone());
        if last.message_id != last.root_message_id {
            references.push(last.message_id.clone());
        }
    }

    let outbound = OutboundEmail {
        from: msg
            .metadata
            .get("from")
            .and_then(Value::as_str)
            .map(String::from),
        to: to_recipients,
        cc: Vec::new(),
        subject,
        body_text: msg.text,
        in_reply_to,
        references,
        message_id: None,
    };

    let smtp = SmtpClient::new(smtp_cfg.clone());
    match smtp.send(&outbound).await {
        Ok(receipt) => {
            let mut guard = state.archive.write().await;
            if let Err(err) =
                guard.ingest_raw_rfc5322(&receipt.raw_rfc5322, EmailDirection::Outbound)
            {
                tracing::warn!(error = %err, "sent outbound email but failed archiving copy");
            }
            Ok(WireChannelAck {
                ok: true,
                message_id: Some(receipt.message_id),
                error: None,
            })
        }
        Err(err) => Ok(WireChannelAck {
            ok: false,
            message_id: None,
            error: Some(err.to_string()),
        }),
    }
}

fn extract_webhook_rfc5322_bytes(
    headers: &HashMap<String, String>,
    body: &str,
) -> Result<Vec<u8>, String> {
    let ct = header_case_insensitive(headers, "content-type")
        .unwrap_or("")
        .to_ascii_lowercase();
    if ct.contains("application/json") || body.trim_start().starts_with('{') {
        let parsed: InboundWebhookJson =
            serde_json::from_str(body).map_err(|err| format!("invalid webhook JSON: {err}"))?;
        if let Some(raw) = parsed.raw_rfc5322 {
            return Ok(raw.into_bytes());
        }
        let from = parsed
            .from
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "webhook JSON requires 'raw_rfc5322' or 'from'".to_string())?;
        let to = parsed
            .to
            .map(StringOrVec::into_vec)
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec!["inbox@localhost".to_string()]);
        let outbound = OutboundEmail {
            from: Some(from.clone()),
            to,
            cc: parsed.cc,
            subject: parsed.subject.unwrap_or_default(),
            body_text: parsed.body.unwrap_or_default(),
            in_reply_to: parsed.in_reply_to,
            references: parsed.references,
            message_id: parsed.message_id,
        };
        let (_, raw) = build_rfc5322_message(&outbound, &from, "webhook.local")
            .map_err(|err| err.to_string())?;
        Ok(raw)
    } else {
        Ok(body.as_bytes().to_vec())
    }
}

fn archived_email_to_json(rec: &ArchivedEmail) -> Value {
    let preview: String = rec.body_text.chars().take(240).collect();
    json!({
        "archive_id": rec.archive_id,
        "message_id": rec.message_id,
        "thread_id": rec.thread_id,
        "root_message_id": rec.root_message_id,
        "parent_message_id": rec.parent_message_id,
        "direction": rec.direction,
        "from": rec.from,
        "to": rec.to,
        "cc": rec.cc,
        "subject": rec.subject,
        "date": rec.date,
        "archived_at": rec.archived_at,
        "body_preview": preview,
        "body_text": rec.body_text,
        "attachments": rec.attachments,
    })
}

fn header_case_insensitive<'a>(
    headers: &'a HashMap<String, String>,
    target: &str,
) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(target))
        .map(|(_, v)| v.as_str())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let manifest = load_embedded_manifest()?;
    if env::args().any(|arg| arg == "--health-check") {
        println!(
            "{}",
            json!({
                "ok": true,
                "id": manifest.id,
                "version": manifest.version,
            })
        );
        return Ok(());
    }

    let endpoint = env::var("FDBASE_WIRE_URL").map_err(|_| {
        SdkError::Protocol("FDBASE_WIRE_URL environment variable is required".into())
    })?;
    let token = env::var("FDBASE_PLUGIN_TOKEN").map_err(|_| {
        SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".into())
    })?;

    let runtime_cfg = EmailRuntimeConfig::from_env();
    let plugin_id = runtime_cfg.plugin_id.clone();
    let version = runtime_cfg.version.clone();
    let state = AppState::new(runtime_cfg)?;

    let mut wire_cfg = WireClientConfig::new(endpoint, token, plugin_id.clone(), version);
    wire_cfg.manifest = Some(manifest);
    wire_cfg.capabilities = vec![
        "tools".to_string(),
        "http".to_string(),
        "channel.outbound".to_string(),
    ];

    let (send_desc, fetch_desc, search_desc) = tool_descriptors(&plugin_id);

    let state_send = state.clone();
    let state_fetch = state.clone();
    let state_search = state.clone();
    let state_http = state.clone();
    let state_outbound = state.clone();
    let state_health = state.clone();

    let client = WireClient::builder(wire_cfg)
        .tool(
            send_desc,
            Arc::new(move |params, _cancel| {
                let st = state_send.clone();
                Box::pin(async move { handle_email_send(st, params).await })
            }),
        )
        .tool(
            fetch_desc,
            Arc::new(move |params, _cancel| {
                let st = state_fetch.clone();
                Box::pin(async move { handle_email_fetch_inbox(st, params).await })
            }),
        )
        .tool(
            search_desc,
            Arc::new(move |params, _cancel| {
                let st = state_search.clone();
                Box::pin(async move { handle_email_archive_search(st, params).await })
            }),
        )
        .on_http(Arc::new(move |req, _cancel| {
            let st = state_http.clone();
            Box::pin(async move { handle_http(st, req).await })
        }))
        .on_channel_outbound(Arc::new(move |msg, _cancel| {
            let st = state_outbound.clone();
            Box::pin(async move { handle_channel_outbound(st, msg).await })
        }))
        .on_health(Arc::new(move || {
            let st = state_health.clone();
            Box::pin(async move {
                let archived_count = st.archive.read().await.len();
                Ok(json!({
                    "ok": true,
                    "plugin": st.config.plugin_id,
                    "archived_count": archived_count,
                }))
            })
        }))
        .build()?;

    state.set_wire_handle(client.handle()).await;

    let shutdown = CancellationToken::new();
    let signal_token = shutdown.clone();
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        tracing::info!("shutdown signal received; closing channel-email sidecar");
        signal_token.cancel();
    });

    client.run_with_reconnect(shutdown).await?;
    Ok(())
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use fdbase_plugin_sdk::{MANIFEST_SCHEMA_VERSION_V2, RuntimeTier, TransportType};
    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    use super::*;

    #[test]
    fn embedded_manifest_is_valid_manifest_v2() -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_embedded_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "channel-email");
        assert_eq!(manifest.slug, "channel-email");
        assert_eq!(manifest.runtime.tier, RuntimeTier::Sidecar);
        assert_eq!(manifest.runtime.transport, TransportType::ReverseWs);
        assert_eq!(
            manifest.capabilities,
            vec!["tools", "http", "channel.outbound"]
        );
        assert_eq!(manifest.public_routes, vec!["/webhook/email/inbound"]);

        let secret_keys: Vec<&str> = manifest
            .vault_secrets
            .iter()
            .map(|s| s.key.as_str())
            .collect();
        assert!(secret_keys.contains(&"EMAIL_IMAP_PASS"));
        assert!(secret_keys.contains(&"EMAIL_SMTP_PASS"));

        assert_eq!(manifest.tools.len(), 3);
        let send_tool = manifest
            .tools
            .iter()
            .find(|t| t.name == "email_send")
            .ok_or("missing email_send tool")?;
        assert_eq!(send_tool.risk_level, ToolRiskLevel::WriteRequiresApproval);

        let fetch_tool = manifest
            .tools
            .iter()
            .find(|t| t.name == "email_fetch_inbox")
            .ok_or("missing email_fetch_inbox tool")?;
        assert_eq!(fetch_tool.risk_level, ToolRiskLevel::ReadOnly);

        let search_tool = manifest
            .tools
            .iter()
            .find(|t| t.name == "email_archive_search")
            .ok_or("missing email_archive_search tool")?;
        assert_eq!(search_tool.risk_level, ToolRiskLevel::ReadOnly);
        Ok(())
    }

    async fn spawn_e2e_mock_imap(
        messages: Vec<Vec<u8>>,
    ) -> Result<u16, Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let mut reader = BufReader::new(stream);
            let _ = reader.get_mut().write_all(b"* OK e2e-imap ready\r\n").await;
            let mut line = String::new();
            loop {
                line.clear();
                let Ok(n) = reader.read_line(&mut line).await else {
                    break;
                };
                if n == 0 {
                    break;
                }
                let trimmed = line.trim_end_matches(['\r', '\n']);
                let mut parts = trimmed.splitn(3, ' ');
                let Some(tag) = parts.next() else {
                    continue;
                };
                let cmd = parts.next().unwrap_or("").to_ascii_uppercase();
                match cmd.as_str() {
                    "LOGIN" => {
                        let _ = reader
                            .get_mut()
                            .write_all(format!("{tag} OK LOGIN\r\n").as_bytes())
                            .await;
                    }
                    "SELECT" => {
                        let _ = reader
                            .get_mut()
                            .write_all(
                                format!("* {} EXISTS\r\n{tag} OK SELECT\r\n", messages.len())
                                    .as_bytes(),
                            )
                            .await;
                    }
                    "FETCH" => {
                        for (idx, raw) in messages.iter().enumerate() {
                            let hdr = format!("* {} FETCH (RFC822 {{{}}}\r\n", idx + 1, raw.len());
                            let _ = reader.get_mut().write_all(hdr.as_bytes()).await;
                            let _ = reader.get_mut().write_all(raw).await;
                            let _ = reader.get_mut().write_all(b")\r\n").await;
                        }
                        let _ = reader
                            .get_mut()
                            .write_all(format!("{tag} OK FETCH\r\n").as_bytes())
                            .await;
                    }
                    "LOGOUT" => {
                        let _ = reader
                            .get_mut()
                            .write_all(format!("* BYE\r\n{tag} OK LOGOUT\r\n").as_bytes())
                            .await;
                        break;
                    }
                    _ => {
                        let _ = reader
                            .get_mut()
                            .write_all(format!("{tag} BAD\r\n").as_bytes())
                            .await;
                    }
                }
            }
        });
        Ok(port)
    }

    async fn spawn_e2e_mock_smtp()
    -> Result<(u16, Arc<Mutex<Vec<String>>>), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let received = Arc::new(Mutex::new(Vec::new()));
        let received_clone = Arc::clone(&received);

        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let sink = Arc::clone(&received_clone);
                tokio::spawn(async move {
                    let mut reader = BufReader::new(stream);
                    let _ = reader.get_mut().write_all(b"220 e2e-smtp ready\r\n").await;
                    let mut line = String::new();
                    loop {
                        line.clear();
                        let Ok(n) = reader.read_line(&mut line).await else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        let trimmed = line.trim_end_matches(['\r', '\n']);
                        if trimmed.starts_with("EHLO ") {
                            let _ = reader
                                .get_mut()
                                .write_all(b"250-e2e-smtp\r\n250 AUTH PLAIN\r\n")
                                .await;
                        } else if trimmed.starts_with("AUTH PLAIN ") {
                            let _ = reader.get_mut().write_all(b"235 OK\r\n").await;
                        } else if trimmed.starts_with("MAIL FROM:")
                            || trimmed.starts_with("RCPT TO:")
                        {
                            let _ = reader.get_mut().write_all(b"250 OK\r\n").await;
                        } else if trimmed == "DATA" {
                            let _ = reader.get_mut().write_all(b"354 Go ahead\r\n").await;
                            let mut payload = String::new();
                            loop {
                                line.clear();
                                let Ok(dn) = reader.read_line(&mut line).await else {
                                    break;
                                };
                                if dn == 0 || line == ".\r\n" || line == ".\n" {
                                    break;
                                }
                                payload.push_str(&line);
                            }
                            sink.lock().await.push(payload);
                            let _ = reader.get_mut().write_all(b"250 Queued\r\n").await;
                        } else if trimmed == "QUIT" {
                            let _ = reader.get_mut().write_all(b"221 Bye\r\n").await;
                            break;
                        }
                    }
                });
            }
        });

        Ok((port, received))
    }

    #[tokio::test]
    async fn e2e_fetch_merge_threads_cas_archive_search_and_outbound_reply()
    -> Result<(), Box<dyn std::error::Error>> {
        let attachment_raw = b"CONFIDENTIAL-CONTRACT-BYTES-2026";
        let expected_sha = hex::encode(Sha256::digest(attachment_raw));
        let attachment_b64 = base64::engine::general_purpose::STANDARD.encode(attachment_raw);

        let email_root = format!(
            concat!(
                "From: Alice <alice@client.io>\r\n",
                "To: support@fdbase.io\r\n",
                "Subject: Contract Renewal\r\n",
                "Message-ID: <contract-root@client.io>\r\n",
                "Content-Type: multipart/mixed; boundary=\"b42\"\r\n",
                "\r\n",
                "--b42\r\n",
                "Content-Type: text/plain\r\n",
                "\r\n",
                "Attached is the renewal draft.\r\n",
                "--b42\r\n",
                "Content-Type: application/pdf\r\n",
                "Content-Disposition: attachment; filename=\"renewal.pdf\"\r\n",
                "Content-Transfer-Encoding: base64\r\n",
                "\r\n",
                "{attachment_b64}\r\n",
                "--b42--\r\n"
            ),
            attachment_b64 = attachment_b64
        )
        .into_bytes();

        let email_reply = concat!(
            "From: Bob <bob@client.io>\r\n",
            "To: support@fdbase.io\r\n",
            "Subject: Re: Contract Renewal\r\n",
            "Message-ID: <contract-reply@client.io>\r\n",
            "In-Reply-To: <contract-root@client.io>\r\n",
            "References: <contract-root@client.io>\r\n",
            "\r\n",
            "Following up on section 4 pricing.\r\n"
        )
        .as_bytes()
        .to_vec();

        let imap_port = spawn_e2e_mock_imap(vec![email_root, email_reply]).await?;
        let (smtp_port, smtp_sink) = spawn_e2e_mock_smtp().await?;

        let mut smtp_cfg = SmtpConfig::new("127.0.0.1", smtp_port, "support@fdbase.io");
        smtp_cfg.username = Some("support@fdbase.io".to_string());
        smtp_cfg.password = Some("smtp-secret".to_string());

        let state = AppState::new(EmailRuntimeConfig {
            plugin_id: "channel-email".to_string(),
            version: "0.1.0".to_string(),
            imap: Some(ImapConfig::new(
                "127.0.0.1",
                imap_port,
                "support@fdbase.io",
                "imap-secret",
            )),
            smtp: Some(smtp_cfg),
            archive: ArchiveConfig {
                max_attachment_bytes: 512,
                index_path: None,
                cas_dir: None,
            },
            webhook_secret: Some("hook-secret-123".to_string()),
        })?;

        // 1. Fetch inbox via tool handler
        let fetch_res = handle_email_fetch_inbox(
            state.clone(),
            WireToolInvokeParams {
                tool_name: "email_fetch_inbox".to_string(),
                space_id: "sp-1".to_string(),
                arguments: json!({ "limit": 10 }),
            },
        )
        .await?;
        assert!(fetch_res.ok);
        assert_eq!(fetch_res.result_json["archived_count"], json!(2));

        let msgs = fetch_res.result_json["messages"]
            .as_array()
            .ok_or("expected messages array")?;
        assert_eq!(msgs.len(), 2);
        let thread_0 = msgs[0]["thread_id"]
            .as_str()
            .ok_or("missing thread_id")?
            .to_string();
        let thread_1 = msgs[1]["thread_id"]
            .as_str()
            .ok_or("missing thread_id")?
            .to_string();
        assert_eq!(thread_0, thread_1);

        // Verify SHA-256 CAS metadata with zero Base64 payload bloat.
        let att_json = &msgs[0]["attachments"][0];
        assert_eq!(att_json["filename"], json!("renewal.pdf"));
        assert_eq!(att_json["byte_len"], json!(attachment_raw.len()));
        assert_eq!(att_json["cas_sha256"], json!(expected_sha));
        assert!(!fetch_res.result_json.to_string().contains(&attachment_b64));

        // 2. Outbound channel reply automatically resolves thread recipient & threading headers
        let ack = handle_channel_outbound(
            state.clone(),
            WireChannelOutboundParams {
                channel: "channel-email".to_string(),
                conversation_ref: thread_0.clone(),
                text: "Confirmed section 4 pricing.".to_string(),
                reply_to: None,
                metadata: json!({}),
            },
        )
        .await?;
        assert!(ack.ok);
        assert!(ack.message_id.is_some());

        // 3. Search across merged thread (now 3 messages: root + reply + outbound reply)
        let search_res = handle_email_archive_search(
            state.clone(),
            WireToolInvokeParams {
                tool_name: "email_archive_search".to_string(),
                space_id: "sp-1".to_string(),
                arguments: json!({ "thread_id": thread_0 }),
            },
        )
        .await?;
        assert!(search_res.ok);
        assert_eq!(search_res.result_json["total"], json!(3));

        // Verify SMTP server received In-Reply-To & References headers
        tokio::time::sleep(Duration::from_millis(20)).await;
        {
            let sent_payloads = smtp_sink.lock().await;
            assert_eq!(sent_payloads.len(), 1);
            assert!(
                sent_payloads[0].contains("In-Reply-To: <contract-reply@client.io>"),
                "missing In-Reply-To in outbound SMTP payload"
            );
            assert!(
                sent_payloads[0].contains("References: <contract-root@client.io>"),
                "missing References in outbound SMTP payload"
            );
        }

        // 4. HTTP webhook security + oversized attachment rejection
        let bad_auth = handle_http(
            state.clone(),
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/webhook/email/inbound".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: Some("From: a@b.com\r\nSubject: Hi\r\n\r\nTest".to_string()),
            },
        )
        .await?;
        assert_eq!(bad_auth.status, 401);

        let mut good_headers = HashMap::new();
        good_headers.insert(
            "x-email-webhook-secret".to_string(),
            "hook-secret-123".to_string(),
        );
        let big_b64 = base64::engine::general_purpose::STANDARD.encode(vec![b'Z'; 1024]);
        let oversized_raw = format!(
            "From: a@b.com\r\nSubject: Huge\r\nMessage-ID: <huge@b.com>\r\nContent-Type: multipart/mixed; boundary=\"x\"\r\n\r\n--x\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"big.dat\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{big_b64}\r\n--x--\r\n"
        );
        let oversized_res = handle_http(
            state.clone(),
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/webhook/email/inbound".to_string(),
                query: HashMap::new(),
                headers: good_headers.clone(),
                body: Some(oversized_raw),
            },
        )
        .await?;
        assert_eq!(oversized_res.status, 413);

        // 5. Valid webhook JSON reply merges into the exact same thread!
        let webhook_ok = handle_http(
            state.clone(),
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/webhook/email/inbound".to_string(),
                query: HashMap::new(),
                headers: good_headers,
                body: Some(
                    json!({
                        "from": "alice@client.io",
                        "to": "support@fdbase.io",
                        "subject": "Re: Contract Renewal",
                        "body": "Signed and returned!",
                        "message_id": "<contract-signed@client.io>",
                        "in_reply_to": "<contract-reply@client.io>"
                    })
                    .to_string(),
                ),
            },
        )
        .await?;
        assert_eq!(webhook_ok.status, 200);
        let parsed_ok: Value = serde_json::from_str(&webhook_ok.body)?;
        assert_eq!(parsed_ok["email"]["thread_id"], json!(thread_0));

        // 6. Invoke email_send tool directly to reply into the same thread and verify archival
        let send_tool_res = handle_email_send(
            state.clone(),
            WireToolInvokeParams {
                tool_name: "email_send".to_string(),
                space_id: "sp-1".to_string(),
                arguments: json!({
                    "to": ["alice@client.io"],
                    "subject": "Re: Contract Renewal",
                    "body": "Countersigned copy archived.",
                    "in_reply_to": "<contract-signed@client.io>",
                    "references": ["<contract-root@client.io>", "<contract-reply@client.io>"]
                }),
            },
        )
        .await?;
        assert!(send_tool_res.ok);
        assert_eq!(send_tool_res.result_json["thread_id"], json!(thread_0));

        // 7. Full-text search finds the webhook email by body keyword and sees all 5 emails in thread
        let body_search = handle_email_archive_search(
            state.clone(),
            WireToolInvokeParams {
                tool_name: "email_archive_search".to_string(),
                space_id: "sp-1".to_string(),
                arguments: json!({ "query": "Signed returned" }),
            },
        )
        .await?;
        assert_eq!(body_search.result_json["total"], json!(1));
        assert_eq!(
            body_search.result_json["results"][0]["message_id"],
            json!("contract-signed@client.io")
        );

        let full_thread = handle_email_archive_search(
            state.clone(),
            WireToolInvokeParams {
                tool_name: "email_archive_search".to_string(),
                space_id: "sp-1".to_string(),
                arguments: json!({ "thread_id": thread_0 }),
            },
        )
        .await?;
        assert_eq!(full_thread.result_json["total"], json!(5));

        // 8. Health endpoint reports archived count
        let health = handle_http(
            state,
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/healthz".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
        )
        .await?;
        assert_eq!(health.status, 200);
        let health_json: Value = serde_json::from_str(&health.body)?;
        assert_eq!(health_json["archived_count"], json!(5));

        Ok(())
    }
}
