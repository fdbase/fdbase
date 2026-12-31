//! FDBase pure-Rust Wire v2 sidecar for Feishu Docs, Drive, Bitable, and Project
//! incremental cursor sync, fail-closed ACL mirroring, and HITL-gated writeback.

mod acl;
mod client;
mod sync;

use std::collections::HashMap;
use std::env;
use std::sync::Arc;

use fdbase_plugin_sdk::{
    ManifestV2, SdkError, ToolDescriptor, ToolRiskLevel, WireClient, WireClientConfig,
    WireHttpInvokeParams, WireHttpInvokeResult, WireToolInvokeParams, WireToolResultParams,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tracing_subscriber::EnvFilter;

use crate::acl::mirror_collaborators;
use crate::client::{FeishuClient, FeishuClientConfig, FeishuSourceKind, WritebackRecordRequest};
use crate::sync::{SyncCursor, SyncRequest, SyncStateStore, pull_incremental};

const EMBEDDED_MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");

/// Shared runtime state accessible across Wire v2 tool and HTTP handlers.
pub struct PluginState {
    pub plugin_id: String,
    pub version: String,
    pub feishu: FeishuClient,
    pub sync_store: SyncStateStore,
}

impl PluginState {
    /// Creates a new [`PluginState`] backed by the provided [`FeishuClient`].
    #[must_use]
    pub fn new(
        plugin_id: impl Into<String>,
        version: impl Into<String>,
        feishu: FeishuClient,
    ) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            version: version.into(),
            feishu,
            sync_store: SyncStateStore::default(),
        }
    }
}

/// Parses and validates the embedded `fdbase-extension.json` manifest against [`ManifestV2`].
pub fn load_manifest() -> Result<ManifestV2, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(EMBEDDED_MANIFEST_JSON)
        .map_err(|err| SdkError::InvalidManifest(format!("parse fdbase-extension.json: {err}")))?;
    manifest.validate()?;
    Ok(manifest)
}

/// Returns the canonical [`ToolDescriptor`] definitions registered by `ext-conn-feishu`.
#[must_use]
pub fn tool_descriptors(module_id: &str) -> Vec<ToolDescriptor> {
    vec![
        ToolDescriptor {
            name: "feishu_sync_pull".to_string(),
            module_id: module_id.to_string(),
            description: "Incrementally pulls Feishu Docs, Drive, Bitable, or Project items with resumable cursor state, CAS attachment metadata, and antiloop echo suppression.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "source": {
                        "type": "string",
                        "enum": ["docs", "drive", "bitable", "project"]
                    },
                    "space_id": { "type": "string" },
                    "folder_token": { "type": "string" },
                    "app_token": { "type": "string" },
                    "table_id": { "type": "string" },
                    "project_key": { "type": "string" },
                    "work_item_type": { "type": "string" },
                    "page_size": { "type": "integer", "minimum": 1, "maximum": 100 },
                    "max_pages": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "reset_cursor": { "type": "boolean" },
                    "cursor": { "type": "object" }
                },
                "required": ["source"]
            }),
        },
        ToolDescriptor {
            name: "feishu_mirror_acl".to_string(),
            module_id: module_id.to_string(),
            description: "Fetches Feishu collaborator permissions for a resource and mirrors them to FDBase SpaceRole values using a fail-closed default.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "resource_token": { "type": "string" },
                    "resource_type": { "type": "string" },
                    "max_pages": { "type": "integer", "minimum": 1, "maximum": 50 }
                },
                "required": ["resource_token"]
            }),
        },
        ToolDescriptor {
            name: "feishu_writeback_record".to_string(),
            module_id: module_id.to_string(),
            description: "HITL-gated writeback of a Feishu Bitable record with antiloop origin_echo metadata and header tagging.".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "app_token": { "type": "string" },
                    "table_id": { "type": "string" },
                    "record_id": { "type": "string" },
                    "fields": { "type": "object" },
                    "idempotency_key": { "type": "string" },
                    "origin_echo": { "type": "string" }
                },
                "required": ["app_token", "table_id", "fields"]
            }),
        },
    ]
}

#[derive(Debug, Deserialize)]
struct SyncPullArgs {
    source: FeishuSourceKind,
    #[serde(default)]
    space_id: Option<String>,
    #[serde(default)]
    folder_token: Option<String>,
    #[serde(default)]
    app_token: Option<String>,
    #[serde(default)]
    table_id: Option<String>,
    #[serde(default)]
    project_key: Option<String>,
    #[serde(default)]
    work_item_type: Option<String>,
    #[serde(default = "default_page_size")]
    page_size: u32,
    #[serde(default = "default_max_pages")]
    max_pages: u32,
    #[serde(default)]
    reset_cursor: bool,
    #[serde(default)]
    cursor: Option<SyncCursor>,
}

const fn default_page_size() -> u32 {
    50
}

const fn default_max_pages() -> u32 {
    10
}

#[derive(Debug, Deserialize)]
struct MirrorAclArgs {
    resource_token: String,
    #[serde(default = "default_resource_type")]
    resource_type: String,
    #[serde(default = "default_acl_max_pages")]
    max_pages: usize,
}

fn default_resource_type() -> String {
    "docx".to_string()
}

const fn default_acl_max_pages() -> usize {
    20
}

#[derive(Debug, Deserialize)]
struct WritebackRecordArgs {
    app_token: String,
    table_id: String,
    #[serde(default)]
    record_id: Option<String>,
    fields: Map<String, Value>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    origin_echo: Option<String>,
}

/// Executes a registered `ext-conn-feishu` tool call.
pub async fn handle_tool_invoke(
    state: Arc<PluginState>,
    params: WireToolInvokeParams,
) -> Result<WireToolResultParams, SdkError> {
    match params.tool_name.as_str() {
        "feishu_sync_pull" => {
            let args: SyncPullArgs =
                serde_json::from_value(params.arguments).map_err(|err| SdkError::Rpc {
                    code: fdbase_plugin_sdk::rpc_code::INVALID_PARAMS,
                    message: format!("invalid feishu_sync_pull arguments: {err}"),
                })?;

            let mut req = SyncRequest {
                source: args.source,
                space_id: args.space_id,
                folder_token: args.folder_token,
                app_token: args.app_token,
                table_id: args.table_id,
                project_key: args.project_key,
                work_item_type: args.work_item_type,
                page_size: args.page_size,
                max_pages: args.max_pages,
                cursor: SyncCursor::default(),
            };
            let scope_key = req.scope_key(&params.space_id);
            req.cursor = if args.reset_cursor {
                SyncCursor::default()
            } else if let Some(explicit) = args.cursor {
                explicit
            } else {
                state.sync_store.get(&scope_key).await
            };

            let result = pull_incremental(&state.feishu, &req)
                .await
                .map_err(|err| SdkError::Protocol(err.to_string()))?;
            state.sync_store.put(scope_key, result.cursor.clone()).await;

            let summary = format!(
                "synced {} {} items (dropped {} echoes, skipped {} unchanged, has_more={})",
                result.items.len(),
                result.source.as_str(),
                result.dropped_echo_count,
                result.skipped_unchanged_count,
                result.has_more
            );
            let result_json = serde_json::to_value(result)
                .map_err(|err| SdkError::Protocol(format!("serialize sync result: {err}")))?;

            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary,
                result_json,
            })
        }
        "feishu_mirror_acl" => {
            let args: MirrorAclArgs =
                serde_json::from_value(params.arguments).map_err(|err| SdkError::Rpc {
                    code: fdbase_plugin_sdk::rpc_code::INVALID_PARAMS,
                    message: format!("invalid feishu_mirror_acl arguments: {err}"),
                })?;

            let collaborators = state
                .feishu
                .list_all_collaborators(&args.resource_token, &args.resource_type, args.max_pages)
                .await
                .map_err(|err| SdkError::Protocol(err.to_string()))?;
            let report =
                mirror_collaborators(&args.resource_token, &args.resource_type, &collaborators);

            let summary = format!(
                "mirrored {} ACL grants for {} ({} fail-closed drops)",
                report.entries.len(),
                report.resource_token,
                report.dropped_count
            );
            let result_json = serde_json::to_value(report)
                .map_err(|err| SdkError::Protocol(format!("serialize acl report: {err}")))?;

            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary,
                result_json,
            })
        }
        "feishu_writeback_record" => {
            let args: WritebackRecordArgs =
                serde_json::from_value(params.arguments).map_err(|err| SdkError::Rpc {
                    code: fdbase_plugin_sdk::rpc_code::INVALID_PARAMS,
                    message: format!("invalid feishu_writeback_record arguments: {err}"),
                })?;

            let write_req = WritebackRecordRequest {
                app_token: args.app_token,
                table_id: args.table_id,
                record_id: args.record_id,
                fields: args.fields,
                idempotency_key: args.idempotency_key,
                origin_echo: args.origin_echo,
            };
            let result = state
                .feishu
                .writeback_bitable_record(&write_req)
                .await
                .map_err(|err| SdkError::Protocol(err.to_string()))?;

            let summary = format!(
                "{} Feishu Bitable record {} with origin_echo={}",
                result.operation, result.record_id, result.origin_echo
            );
            let result_json = serde_json::to_value(result)
                .map_err(|err| SdkError::Protocol(format!("serialize writeback result: {err}")))?;

            Ok(WireToolResultParams {
                tool_name: Some(params.tool_name),
                ok: true,
                summary,
                result_json,
            })
        }
        other => Err(SdkError::Rpc {
            code: fdbase_plugin_sdk::rpc_code::METHOD_NOT_FOUND,
            message: format!("unknown tool '{other}'"),
        }),
    }
}

/// Handles Wire v2 `http.invoke` status and sync routes.
pub async fn handle_http_invoke(
    state: Arc<PluginState>,
    req: WireHttpInvokeParams,
) -> Result<WireHttpInvokeResult, SdkError> {
    let mut headers = HashMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/status") => {
            let tracked_cursors = state.sync_store.len().await;
            let tools: Vec<String> = tool_descriptors(&state.plugin_id)
                .into_iter()
                .map(|t| t.name)
                .collect();
            Ok(WireHttpInvokeResult {
                status: 200,
                headers,
                body: json!({
                    "ok": true,
                    "plugin_id": state.plugin_id,
                    "version": state.version,
                    "api_base": state.feishu.api_base(),
                    "credentials_configured": state.feishu.has_credentials(),
                    "tracked_cursors": tracked_cursors,
                    "tools": tools,
                })
                .to_string(),
            })
        }
        ("GET", "/sync/cursor") => {
            if let Some(key) = req.query.get("key") {
                let cursor = state.sync_store.get(key).await;
                Ok(WireHttpInvokeResult {
                    status: 200,
                    headers,
                    body: json!({ "key": key, "cursor": cursor }).to_string(),
                })
            } else {
                let snapshot = state.sync_store.snapshot().await;
                Ok(WireHttpInvokeResult {
                    status: 200,
                    headers,
                    body: json!({ "cursors": snapshot }).to_string(),
                })
            }
        }
        ("POST", "/sync/pull") => {
            let Some(raw_body) = req.body.as_deref() else {
                return Ok(WireHttpInvokeResult {
                    status: 400,
                    headers,
                    body: json!({ "error": "missing JSON request body" }).to_string(),
                });
            };
            let parsed_val: Value = match serde_json::from_str(raw_body) {
                Ok(v) => v,
                Err(err) => {
                    return Ok(WireHttpInvokeResult {
                        status: 400,
                        headers,
                        body: json!({ "error": format!("invalid JSON body: {err}") }).to_string(),
                    });
                }
            };
            let host_space_id = parsed_val
                .get("host_space_id")
                .and_then(Value::as_str)
                .unwrap_or("default")
                .to_string();

            let invoke = WireToolInvokeParams {
                tool_name: "feishu_sync_pull".to_string(),
                space_id: host_space_id,
                arguments: parsed_val,
            };
            match handle_tool_invoke(state, invoke).await {
                Ok(tool_res) => Ok(WireHttpInvokeResult {
                    status: 200,
                    headers,
                    body: tool_res.result_json.to_string(),
                }),
                Err(SdkError::Rpc {
                    code: fdbase_plugin_sdk::rpc_code::INVALID_PARAMS,
                    message,
                }) => Ok(WireHttpInvokeResult {
                    status: 400,
                    headers,
                    body: json!({ "error": message }).to_string(),
                }),
                Err(err) => Ok(WireHttpInvokeResult {
                    status: 502,
                    headers,
                    body: json!({ "error": err.to_string() }).to_string(),
                }),
            }
        }
        _ => Ok(WireHttpInvokeResult {
            status: 404,
            headers,
            body: json!({ "error": "route not found" }).to_string(),
        }),
    }
}

/// Builds the configured Wire v2 [`WireClient`] with all tools, HTTP routes,
/// and health probe registered.
pub fn build_wire_client(
    endpoint: String,
    token: String,
    state: Arc<PluginState>,
) -> Result<WireClient, SdkError> {
    let manifest = load_manifest()?;
    let mut config = WireClientConfig::new(
        endpoint,
        token,
        state.plugin_id.clone(),
        state.version.clone(),
    );
    config.capabilities = manifest.capabilities.clone();
    config.manifest = Some(manifest);

    let mut builder = WireClient::builder(config);
    for descriptor in tool_descriptors(&state.plugin_id) {
        let tool_state = Arc::clone(&state);
        builder = builder.tool(
            descriptor,
            Arc::new(move |params, cancel| {
                let st = Arc::clone(&tool_state);
                Box::pin(async move {
                    if cancel.is_cancelled() {
                        return Err(SdkError::Cancelled);
                    }
                    handle_tool_invoke(st, params).await
                })
            }),
        );
    }

    let http_state = Arc::clone(&state);
    builder = builder.on_http(Arc::new(move |req, cancel| {
        let st = Arc::clone(&http_state);
        Box::pin(async move {
            if cancel.is_cancelled() {
                return Err(SdkError::Cancelled);
            }
            handle_http_invoke(st, req).await
        })
    }));

    let health_state = Arc::clone(&state);
    builder = builder.on_health(Arc::new(move || {
        let st = Arc::clone(&health_state);
        Box::pin(async move {
            let tracked_cursors = st.sync_store.len().await;
            Ok(json!({
                "ok": true,
                "plugin_id": st.plugin_id,
                "version": st.version,
                "credentials_configured": st.feishu.has_credentials(),
                "tracked_cursors": tracked_cursors,
            }))
        })
    }));

    builder.build()
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    if env::args().any(|arg| arg == "--validate-manifest") {
        let manifest = load_manifest()?;
        tracing::info!(plugin_id = %manifest.id, version = %manifest.version, "manifest v2 valid");
        return Ok(());
    }

    let endpoint = env::var("FDBASE_WIRE_URL").map_err(|_| {
        SdkError::Protocol("FDBASE_WIRE_URL environment variable is required".to_string())
    })?;
    let token = env::var("FDBASE_PLUGIN_TOKEN").map_err(|_| {
        SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".to_string())
    })?;
    let plugin_id = env::var("FDBASE_PLUGIN_ID").unwrap_or_else(|_| "ext-conn-feishu".to_string());
    let version = env::var("FDBASE_PLUGIN_VERSION").unwrap_or_else(|_| "0.1.0".to_string());

    let feishu_cfg = FeishuClientConfig::from_env();
    let feishu = FeishuClient::new(feishu_cfg)?;
    let state = Arc::new(PluginState::new(plugin_id, version, feishu));
    let client = build_wire_client(endpoint, token, state)?;

    tokio::select! {
        res = client.run_with_reconnect(Default::default()) => {
            res?;
        }
        () = wait_for_shutdown_signal() => {
            tracing::info!("shutdown signal received; stopping ext-conn-feishu sidecar");
        }
    }

    Ok(())
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            () = async {
                if let Some(ref mut s) = sigterm {
                    let _ = s.recv().await;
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
    use std::sync::atomic::{AtomicUsize, Ordering};

    use fdbase_plugin_sdk::{MANIFEST_SCHEMA_VERSION_V2, RuntimeTier, TransportType};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    use super::*;
    use crate::acl::{AclMirrorReport, SpaceRole};
    use crate::client::{ORIGIN_ECHO_HEADER, ORIGIN_ECHO_VALUE};
    use crate::sync::SyncPullResult;

    #[derive(Debug, Clone)]
    struct RecordedRequest {
        method: String,
        path: String,
        query: HashMap<String, String>,
        headers: HashMap<String, String>,
        body: String,
    }

    struct MockFeishuServer {
        base_url: String,
        requests: Arc<Mutex<Vec<RecordedRequest>>>,
        auth_calls: Arc<AtomicUsize>,
        bitable_v2_updated: Arc<AtomicUsize>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl MockFeishuServer {
        async fn start() -> Result<Self, Box<dyn std::error::Error>> {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let addr = listener.local_addr()?;
            let requests = Arc::new(Mutex::new(Vec::new()));
            let auth_calls = Arc::new(AtomicUsize::new(0));
            let bitable_v2_updated = Arc::new(AtomicUsize::new(0));

            let reqs_ref = Arc::clone(&requests);
            let auth_ref = Arc::clone(&auth_calls);
            let upd_ref = Arc::clone(&bitable_v2_updated);

            let handle = tokio::spawn(async move {
                loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let reqs = Arc::clone(&reqs_ref);
                    let auth = Arc::clone(&auth_ref);
                    let upd = Arc::clone(&upd_ref);
                    tokio::spawn(async move {
                        let Ok(parsed) = read_http_request(&mut stream).await else {
                            return;
                        };
                        {
                            let mut guard = reqs.lock().await;
                            guard.push(parsed.clone());
                        }
                        let (status, body) = route_mock_feishu(&parsed, &auth, &upd);
                        let resp = format!(
                            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    });
                }
            });

            Ok(Self {
                base_url: format!("http://{addr}/open-apis"),
                requests,
                auth_calls,
                bitable_v2_updated,
                handle,
            })
        }

        fn trigger_bitable_update(&self) {
            self.bitable_v2_updated.store(1, Ordering::SeqCst);
        }
    }

    impl Drop for MockFeishuServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    async fn read_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> Result<RecordedRequest, Box<dyn std::error::Error + Send + Sync>> {
        let mut buf = Vec::with_capacity(4096);
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                return Err("eof before headers".into());
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };

        let header_text = String::from_utf8_lossy(&buf[..header_end]);
        let mut lines = header_text.split("\r\n");
        let request_line = lines.next().unwrap_or_default();
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or_default().to_string();
        let raw_target = parts.next().unwrap_or_default();
        let (path, query_str) = match raw_target.split_once('?') {
            Some((p, q)) => (p.to_string(), q),
            None => (raw_target.to_string(), ""),
        };

        let mut query = HashMap::new();
        for pair in query_str.split('&').filter(|s| !s.is_empty()) {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            query.insert(k.to_string(), v.to_string());
        }

        let mut headers = HashMap::new();
        let mut content_length = 0usize;
        for line in lines.filter(|l| !l.is_empty()) {
            if let Some((k, v)) = line.split_once(':') {
                let lower = k.trim().to_ascii_lowercase();
                let val = v.trim().to_string();
                if lower == "content-length" {
                    content_length = val.parse::<usize>().unwrap_or(0);
                }
                headers.insert(lower, val);
            }
        }

        while buf.len() < header_end + content_length {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }

        let body_slice = &buf[header_end..(header_end + content_length).min(buf.len())];
        let body = String::from_utf8_lossy(body_slice).to_string();

        Ok(RecordedRequest {
            method,
            path,
            query,
            headers,
            body,
        })
    }

    fn route_mock_feishu(
        req: &RecordedRequest,
        auth_calls: &AtomicUsize,
        bitable_v2_updated: &AtomicUsize,
    ) -> (u16, String) {
        if req.method == "POST" && req.path == "/open-apis/auth/v3/tenant_access_token/internal" {
            let count = auth_calls.fetch_add(1, Ordering::SeqCst) + 1;
            return (
                200,
                json!({
                    "code": 0,
                    "msg": "ok",
                    "tenant_access_token": format!("t-mock-token-{count}"),
                    "expire": 7200
                })
                .to_string(),
            );
        }

        let auth_ok = req
            .headers
            .get("authorization")
            .is_some_and(|v| v.starts_with("Bearer t-mock-token-"));
        if !auth_ok {
            return (
                401,
                json!({ "code": 99991663, "msg": "invalid access token" }).to_string(),
            );
        }

        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/open-apis/bitable/v1/apps/app_demo/tables/tbl_tasks/records") => {
                let page_token = req.query.get("page_token").map(String::as_str);
                let updated = bitable_v2_updated.load(Ordering::SeqCst) > 0;
                match page_token {
                    None => (
                        200,
                        json!({
                            "code": 0,
                            "msg": "ok",
                            "data": {
                                "has_more": true,
                                "page_token": "p2",
                                "items": [
                                    {
                                        "record_id": "rec_1",
                                        "last_modified_time": if updated { 1700000500 } else { 1700000100 },
                                        "fields": {
                                            "title": if updated { "Task One (Updated)" } else { "Task One" },
                                            "status": "open",
                                            "files": [{
                                                "file_token": "boxcn_att1",
                                                "name": "brief.pdf",
                                                "type": "application/pdf",
                                                "size": 1024,
                                                "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                                                "url": "https://open.feishu.cn/files/boxcn_att1"
                                            }]
                                        }
                                    },
                                    {
                                        "record_id": "rec_echo_1",
                                        "last_modified_time": 1700000150,
                                        "fields": {
                                            "title": "Self Echoed Record",
                                            "origin_echo": "fdbase"
                                        }
                                    }
                                ]
                            }
                        })
                        .to_string(),
                    ),
                    Some("p2") => (
                        200,
                        json!({
                            "code": 0,
                            "msg": "ok",
                            "data": {
                                "has_more": false,
                                "page_token": "",
                                "items": [
                                    {
                                        "record_id": "rec_2",
                                        "last_modified_time": 1700000080,
                                        "fields": {
                                            "title": "Task Two (Out-Of-Order TS)"
                                        }
                                    },
                                    {
                                        "record_id": "rec_3",
                                        "last_modified_time": 1700000250,
                                        "fields": {
                                            "title": "Task Three"
                                        }
                                    }
                                ]
                            }
                        })
                        .to_string(),
                    ),
                    _ => (
                        200,
                        json!({ "code": 0, "msg": "ok", "data": { "has_more": false, "items": [] } })
                            .to_string(),
                    ),
                }
            }
            ("GET", "/open-apis/docx/v1/documents") => (
                200,
                json!({
                    "code": 0,
                    "msg": "ok",
                    "data": {
                        "has_more": false,
                        "items": [
                            {
                                "document_id": "doc_1",
                                "title": "Architecture Spec",
                                "content": "Wire v2 pure-Rust connector",
                                "modified_ts": 1700000300,
                                "attachments": [{
                                    "file_token": "img_1",
                                    "name": "arch.png",
                                    "mime_type": "image/png",
                                    "size_bytes": 512
                                }]
                            },
                            {
                                "document_id": "doc_echo",
                                "title": "Echo Doc",
                                "content": "ignore me",
                                "modified_ts": 1700000310,
                                "origin_echo": "fdbase"
                            }
                        ]
                    }
                })
                .to_string(),
            ),
            ("GET", "/open-apis/drive/v1/files") => (
                200,
                json!({
                    "code": 0,
                    "msg": "ok",
                    "data": {
                        "has_more": false,
                        "files": [
                            {
                                "token": "drv_file_1",
                                "name": "Q4-Plan.xlsx",
                                "type": "sheet",
                                "mime_type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                                "size_bytes": 8192,
                                "modified_time": 1700000400,
                                "url": "https://open.feishu.cn/sheets/drv_file_1"
                            }
                        ]
                    }
                })
                .to_string(),
            ),
            ("GET", "/open-apis/project/v1/projects/proj_alpha/work_items") => (
                200,
                json!({
                    "code": 0,
                    "msg": "ok",
                    "data": {
                        "has_more": false,
                        "items": [
                            {
                                "work_item_id": "wi_101",
                                "name": "Ship Wire v2 Connector",
                                "description": "Merge docs/drive/bitable/project",
                                "status": "in_progress",
                                "updated_at": 1700000450
                            }
                        ]
                    }
                })
                .to_string(),
            ),
            ("GET", "/open-apis/drive/v1/permissions/doccn_acl_1/members") => {
                match req.query.get("page_token").map(String::as_str) {
                    None => (
                        200,
                        json!({
                            "code": 0,
                            "msg": "ok",
                            "data": {
                                "has_more": true,
                                "page_token": "acl_p2",
                                "items": [
                                    { "member_type": "openid", "member_id": "ou_1", "perm": "view" },
                                    { "member_type": "openid", "member_id": "ou_2", "perm": "edit" }
                                ]
                            }
                        })
                        .to_string(),
                    ),
                    Some("acl_p2") => (
                        200,
                        json!({
                            "code": 0,
                            "msg": "ok",
                            "data": {
                                "has_more": false,
                                "items": [
                                    { "member_type": "openid", "member_id": "ou_3", "perm": "full_access" },
                                    { "member_type": "openid", "member_id": "ou_bad", "perm": "comment_only" }
                                ]
                            }
                        })
                        .to_string(),
                    ),
                    _ => (
                        200,
                        json!({ "code": 0, "msg": "ok", "data": { "has_more": false, "items": [] } })
                            .to_string(),
                    ),
                }
            }
            ("POST", "/open-apis/bitable/v1/apps/app_demo/tables/tbl_tasks/records") => {
                let parsed: Value = serde_json::from_str(&req.body).unwrap_or(Value::Null);
                let fields = parsed.get("fields").cloned().unwrap_or(Value::Null);
                (
                    200,
                    json!({
                        "code": 0,
                        "msg": "ok",
                        "data": {
                            "record": {
                                "record_id": "rec_created_99",
                                "fields": fields
                            }
                        }
                    })
                    .to_string(),
                )
            }
            ("PUT", "/open-apis/bitable/v1/apps/app_demo/tables/tbl_tasks/records/rec_1") => {
                let parsed: Value = serde_json::from_str(&req.body).unwrap_or(Value::Null);
                let fields = parsed.get("fields").cloned().unwrap_or(Value::Null);
                (
                    200,
                    json!({
                        "code": 0,
                        "msg": "ok",
                        "data": {
                            "record": {
                                "record_id": "rec_1",
                                "fields": fields
                            }
                        }
                    })
                    .to_string(),
                )
            }
            _ => (
                404,
                json!({ "code": 404, "msg": format!("unmocked route {} {}", req.method, req.path) })
                    .to_string(),
            ),
        }
    }

    #[test]
    fn manifest_json_validates_against_manifest_v2_and_declares_required_fields()
    -> Result<(), Box<dyn std::error::Error>> {
        let manifest = load_manifest()?;
        assert_eq!(manifest.schema_version, MANIFEST_SCHEMA_VERSION_V2);
        assert_eq!(manifest.id, "ext-conn-feishu");
        assert_eq!(manifest.slug, "ext-conn-feishu");
        assert_eq!(manifest.runtime.tier, RuntimeTier::Sidecar);
        assert_eq!(manifest.runtime.transport, TransportType::ReverseWs);
        assert_eq!(manifest.capabilities, vec!["tools", "http"]);

        let secret_keys: Vec<&str> = manifest
            .vault_secrets
            .iter()
            .map(|s| s.key.as_str())
            .collect();
        assert_eq!(secret_keys, vec!["FEISHU_APP_ID", "FEISHU_APP_SECRET"]);

        let writeback = manifest
            .tools
            .iter()
            .find(|t| t.name == "feishu_writeback_record")
            .ok_or("missing feishu_writeback_record tool")?;
        assert_eq!(writeback.risk_level, ToolRiskLevel::WriteRequiresApproval);

        let sync_pull = manifest
            .tools
            .iter()
            .find(|t| t.name == "feishu_sync_pull")
            .ok_or("missing feishu_sync_pull tool")?;
        assert_eq!(sync_pull.risk_level, ToolRiskLevel::ReadOnly);

        let mirror_acl = manifest
            .tools
            .iter()
            .find(|t| t.name == "feishu_mirror_acl")
            .ok_or("missing feishu_mirror_acl tool")?;
        assert_eq!(mirror_acl.risk_level, ToolRiskLevel::ReadOnly);
        Ok(())
    }

    #[tokio::test]
    async fn multipage_incremental_cursor_resume_antiloop_and_token_caching()
    -> Result<(), Box<dyn std::error::Error>> {
        let server = MockFeishuServer::start().await?;
        let client = FeishuClient::new(FeishuClientConfig::new(
            &server.base_url,
            "cli_test_app",
            "sec_test_secret",
        ))?;

        // Run 1: fetch only page 1 (max_pages = 1)
        let req1 = SyncRequest {
            source: FeishuSourceKind::Bitable,
            space_id: None,
            folder_token: None,
            app_token: Some("app_demo".to_string()),
            table_id: Some("tbl_tasks".to_string()),
            project_key: None,
            work_item_type: None,
            page_size: 2,
            max_pages: 1,
            cursor: SyncCursor::default(),
        };
        let res1 = pull_incremental(&client, &req1).await?;
        assert_eq!(res1.pages_fetched_this_run, 1);
        assert!(res1.has_more);
        assert_eq!(res1.cursor.page_token.as_deref(), Some("p2"));
        assert_eq!(res1.cursor.last_modified_ts, 1_700_000_100);
        // rec_echo_1 must be dropped by antiloop filter!
        assert_eq!(res1.dropped_echo_count, 1);
        assert_eq!(res1.dropped_echo_ids, vec!["rec_echo_1"]);
        assert_eq!(res1.items.len(), 1);
        assert_eq!(res1.items[0].external_id, "rec_1");
        assert_eq!(res1.items[0].attachments.len(), 1);
        assert_eq!(res1.items[0].attachments[0].cas_status, "verified_digest");
        assert_eq!(
            res1.items[0].attachments[0].cas_digest,
            "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        );

        // Simulate sidecar restart: persist cursor JSON and restore it.
        let persisted_cursor_json = res1.cursor.to_json_string()?;
        let restored_cursor = SyncCursor::from_json_str(&persisted_cursor_json)?;

        // Run 2: resume from restored cursor -> fetches page 2 (including out-of-order TS rec_2)
        let req2 = SyncRequest {
            cursor: restored_cursor,
            max_pages: 5,
            ..req1.clone()
        };
        let res2 = pull_incremental(&client, &req2).await?;
        assert!(!res2.has_more);
        assert_eq!(res2.cursor.page_token, None);
        assert_eq!(res2.cursor.last_modified_ts, 1_700_000_250);
        assert_eq!(res2.items.len(), 2);
        assert_eq!(res2.items[0].external_id, "rec_2");
        assert_eq!(res2.items[1].external_id, "rec_3");
        assert_eq!(res2.cursor.synced_ids.len(), 3);

        // Run 3: incremental sync after rec_1 is modified upstream -> only rec_1 is re-emitted
        server.trigger_bitable_update();
        let req3 = SyncRequest {
            cursor: res2.cursor.clone(),
            max_pages: 5,
            ..req1
        };
        let res3 = pull_incremental(&client, &req3).await?;
        assert!(!res3.has_more);
        assert_eq!(res3.dropped_echo_count, 1);
        assert_eq!(res3.skipped_unchanged_count, 2);
        assert_eq!(res3.items.len(), 1);
        assert_eq!(res3.items[0].external_id, "rec_1");
        assert_eq!(res3.items[0].title, "Task One (Updated)");
        assert_eq!(res3.cursor.last_modified_ts, 1_700_000_500);

        // Tenant token must have been cached across all 4 paginated HTTP calls!
        assert_eq!(server.auth_calls.load(Ordering::SeqCst), 1);

        // Invalidating token forces one refresh on next call.
        client.invalidate_token().await;
        let _ = client.tenant_access_token().await?;
        assert_eq!(server.auth_calls.load(Ordering::SeqCst), 2);
        Ok(())
    }

    #[tokio::test]
    async fn docs_drive_project_fetchers_and_writeback_antiloop_payloads()
    -> Result<(), Box<dyn std::error::Error>> {
        let server = MockFeishuServer::start().await?;
        let client = FeishuClient::new(FeishuClientConfig::new(
            &server.base_url,
            "cli_test_app",
            "sec_test_secret",
        ))?;

        // Docs sync (suppresses doc_echo, normalizes pending CAS attachment)
        let docs_res = pull_incremental(
            &client,
            &SyncRequest {
                source: FeishuSourceKind::Docs,
                space_id: Some("spc_1".to_string()),
                folder_token: None,
                app_token: None,
                table_id: None,
                project_key: None,
                work_item_type: None,
                page_size: 20,
                max_pages: 2,
                cursor: SyncCursor::default(),
            },
        )
        .await?;
        assert_eq!(docs_res.items.len(), 1);
        assert_eq!(docs_res.dropped_echo_count, 1);
        assert_eq!(
            docs_res.items[0].attachments[0].cas_status,
            "pending_ingest"
        );

        // Drive sync
        let drive_res = pull_incremental(
            &client,
            &SyncRequest {
                source: FeishuSourceKind::Drive,
                space_id: None,
                folder_token: Some("fld_root".to_string()),
                app_token: None,
                table_id: None,
                project_key: None,
                work_item_type: None,
                page_size: 20,
                max_pages: 2,
                cursor: SyncCursor::default(),
            },
        )
        .await?;
        assert_eq!(drive_res.items.len(), 1);
        assert_eq!(drive_res.items[0].external_id, "drv_file_1");
        assert_eq!(drive_res.items[0].attachments.len(), 1);

        // Project sync
        let project_res = pull_incremental(
            &client,
            &SyncRequest {
                source: FeishuSourceKind::Project,
                space_id: None,
                folder_token: None,
                app_token: None,
                table_id: None,
                project_key: Some("proj_alpha".to_string()),
                work_item_type: Some("story".to_string()),
                page_size: 20,
                max_pages: 2,
                cursor: SyncCursor::default(),
            },
        )
        .await?;
        assert_eq!(project_res.items.len(), 1);
        assert_eq!(project_res.items[0].item_id, "feishu:project:wi_101");

        // Create writeback (POST) with antiloop header + payload tag
        let mut create_fields = Map::new();
        create_fields.insert("title".to_string(), json!("Created From FDBase"));
        let created = client
            .writeback_bitable_record(&WritebackRecordRequest {
                app_token: "app_demo".to_string(),
                table_id: "tbl_tasks".to_string(),
                record_id: None,
                fields: create_fields,
                idempotency_key: Some("idem-create-1".to_string()),
                origin_echo: None,
            })
            .await?;
        assert_eq!(created.operation, "create");
        assert_eq!(created.record_id, "rec_created_99");
        assert_eq!(created.origin_echo, ORIGIN_ECHO_VALUE);
        assert_eq!(created.fields["origin_echo"], json!("fdbase"));

        // Update writeback (PUT)
        let mut update_fields = Map::new();
        update_fields.insert("status".to_string(), json!("done"));
        let updated = client
            .writeback_bitable_record(&WritebackRecordRequest {
                app_token: "app_demo".to_string(),
                table_id: "tbl_tasks".to_string(),
                record_id: Some("rec_1".to_string()),
                fields: update_fields,
                idempotency_key: Some("idem-update-1".to_string()),
                origin_echo: None,
            })
            .await?;
        assert_eq!(updated.operation, "update");
        assert_eq!(updated.record_id, "rec_1");
        assert_eq!(updated.fields["origin_echo"], json!("fdbase"));

        // Verify exact recorded HTTP headers and bodies on the mock server
        let recorded = server.requests.lock().await;
        let post_req = recorded
            .iter()
            .find(|r| {
                r.method == "POST"
                    && r.path == "/open-apis/bitable/v1/apps/app_demo/tables/tbl_tasks/records"
            })
            .ok_or("missing POST writeback request")?;
        assert_eq!(
            post_req.headers.get(ORIGIN_ECHO_HEADER).map(String::as_str),
            Some("fdbase")
        );
        assert_eq!(
            post_req
                .headers
                .get("x-idempotency-key")
                .map(String::as_str),
            Some("idem-create-1")
        );
        let post_json: Value = serde_json::from_str(&post_req.body)?;
        assert_eq!(post_json["origin_echo"], json!("fdbase"));
        assert_eq!(post_json["fields"]["origin_echo"], json!("fdbase"));
        assert_eq!(post_json["fields"]["title"], json!("Created From FDBase"));

        let put_req = recorded
            .iter()
            .find(|r| {
                r.method == "PUT"
                    && r.path
                        == "/open-apis/bitable/v1/apps/app_demo/tables/tbl_tasks/records/rec_1"
            })
            .ok_or("missing PUT writeback request")?;
        assert_eq!(
            put_req.headers.get(ORIGIN_ECHO_HEADER).map(String::as_str),
            Some("fdbase")
        );
        Ok(())
    }

    #[tokio::test]
    async fn tool_handlers_http_routes_and_wire_client_builder_e2e()
    -> Result<(), Box<dyn std::error::Error>> {
        let server = MockFeishuServer::start().await?;
        let client = FeishuClient::new(FeishuClientConfig::new(
            &server.base_url,
            "cli_test_app",
            "sec_test_secret",
        ))?;
        let state = Arc::new(PluginState::new("ext-conn-feishu", "0.1.0", client));

        // 1. Tool: feishu_mirror_acl across 2 pages with fail-closed drop
        let acl_res = handle_tool_invoke(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: "feishu_mirror_acl".to_string(),
                space_id: "space_1".to_string(),
                arguments: json!({
                    "resource_token": "doccn_acl_1",
                    "resource_type": "docx"
                }),
            },
        )
        .await?;
        assert!(acl_res.ok);
        let acl_report: AclMirrorReport = serde_json::from_value(acl_res.result_json)?;
        assert_eq!(acl_report.entries.len(), 3);
        assert_eq!(acl_report.dropped_count, 1);
        assert_eq!(acl_report.entries[0].role, SpaceRole::Viewer);
        assert_eq!(acl_report.entries[1].role, SpaceRole::Editor);
        assert_eq!(acl_report.entries[2].role, SpaceRole::Admin);

        // 2. Tool: feishu_sync_pull stores cursor in SyncStateStore and resumes automatically
        let pull1 = handle_tool_invoke(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: "feishu_sync_pull".to_string(),
                space_id: "space_1".to_string(),
                arguments: json!({
                    "source": "bitable",
                    "app_token": "app_demo",
                    "table_id": "tbl_tasks",
                    "max_pages": 1
                }),
            },
        )
        .await?;
        assert!(pull1.ok);
        let pull1_parsed: SyncPullResult = serde_json::from_value(pull1.result_json)?;
        assert!(pull1_parsed.has_more);
        assert_eq!(pull1_parsed.items.len(), 1);

        // Second call omits cursor -> resumes stored cursor from page 2!
        let pull2 = handle_tool_invoke(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: "feishu_sync_pull".to_string(),
                space_id: "space_1".to_string(),
                arguments: json!({
                    "source": "bitable",
                    "app_token": "app_demo",
                    "table_id": "tbl_tasks",
                    "max_pages": 5
                }),
            },
        )
        .await?;
        let pull2_parsed: SyncPullResult = serde_json::from_value(pull2.result_json)?;
        assert!(!pull2_parsed.has_more);
        assert_eq!(pull2_parsed.items.len(), 2);

        // 3. Tool: feishu_writeback_record
        let wb_res = handle_tool_invoke(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: "feishu_writeback_record".to_string(),
                space_id: "space_1".to_string(),
                arguments: json!({
                    "app_token": "app_demo",
                    "table_id": "tbl_tasks",
                    "fields": { "title": "Approved Writeback" }
                }),
            },
        )
        .await?;
        assert!(wb_res.ok);
        assert_eq!(wb_res.result_json["record_id"], json!("rec_created_99"));
        assert_eq!(wb_res.result_json["origin_echo"], json!("fdbase"));

        // 4. HTTP routes: GET /status, GET /sync/cursor, POST /sync/pull, 404
        let status_res = handle_http_invoke(
            Arc::clone(&state),
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/status".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
        )
        .await?;
        assert_eq!(status_res.status, 200);
        let status_json: Value = serde_json::from_str(&status_res.body)?;
        assert_eq!(status_json["ok"], json!(true));
        assert_eq!(status_json["tracked_cursors"], json!(1));

        let cursor_res = handle_http_invoke(
            Arc::clone(&state),
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/sync/cursor".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
        )
        .await?;
        assert_eq!(cursor_res.status, 200);

        let http_pull_res = handle_http_invoke(
            Arc::clone(&state),
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/sync/pull".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: Some(json!({ "source": "docs" }).to_string()),
            },
        )
        .await?;
        assert_eq!(http_pull_res.status, 200);
        let http_pull_json: Value = serde_json::from_str(&http_pull_res.body)?;
        assert_eq!(http_pull_json["items"].as_array().map(Vec::len), Some(1));

        let not_found = handle_http_invoke(
            Arc::clone(&state),
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/nonexistent".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: None,
            },
        )
        .await?;
        assert_eq!(not_found.status, 404);

        let bad_json = handle_http_invoke(
            Arc::clone(&state),
            WireHttpInvokeParams {
                method: "POST".to_string(),
                path: "/sync/pull".to_string(),
                query: HashMap::new(),
                headers: HashMap::new(),
                body: Some("{not-json".to_string()),
            },
        )
        .await?;
        assert_eq!(bad_json.status, 400);

        let mut cursor_query = HashMap::new();
        cursor_query.insert(
            "key".to_string(),
            "space_1:bitable:app_demo:tbl_tasks".to_string(),
        );
        let scoped_cursor = handle_http_invoke(
            Arc::clone(&state),
            WireHttpInvokeParams {
                method: "GET".to_string(),
                path: "/sync/cursor".to_string(),
                query: cursor_query,
                headers: HashMap::new(),
                body: None,
            },
        )
        .await?;
        assert_eq!(scoped_cursor.status, 200);
        let scoped_json: Value = serde_json::from_str(&scoped_cursor.body)?;
        assert_eq!(scoped_json["cursor"]["last_modified_ts"], json!(1700000250));

        // 5. Reset cursor flag re-pulls from page 1 cleanly
        let reset_pull = handle_tool_invoke(
            Arc::clone(&state),
            WireToolInvokeParams {
                tool_name: "feishu_sync_pull".to_string(),
                space_id: "space_1".to_string(),
                arguments: json!({
                    "source": "bitable",
                    "app_token": "app_demo",
                    "table_id": "tbl_tasks",
                    "max_pages": 1,
                    "reset_cursor": true
                }),
            },
        )
        .await?;
        let reset_parsed: SyncPullResult = serde_json::from_value(reset_pull.result_json)?;
        assert!(reset_parsed.has_more);
        assert_eq!(reset_parsed.items.len(), 1);
        assert_eq!(reset_parsed.items[0].external_id, "rec_1");

        // 6. WireClient builder validates manifest & wires all handlers cleanly
        let _wire_client = build_wire_client(
            "ws://127.0.0.1:9000/api/v1/ext/wire/ws".to_string(),
            "test-token".to_string(),
            state,
        )?;
        Ok(())
    }

    #[tokio::test]
    async fn missing_credentials_and_missing_bitable_params_fail_cleanly()
    -> Result<(), Box<dyn std::error::Error>> {
        let server = MockFeishuServer::start().await?;
        let unauth_client = FeishuClient::new(FeishuClientConfig::new(&server.base_url, "", ""))?;
        let auth_err = unauth_client.tenant_access_token().await;
        assert!(matches!(
            auth_err,
            Err(crate::client::FeishuClientError::Auth(_))
        ));

        let authed_client = FeishuClient::new(FeishuClientConfig::new(
            &server.base_url,
            "cli_ok",
            "sec_ok",
        ))?;
        let missing_params = pull_incremental(
            &authed_client,
            &SyncRequest {
                source: FeishuSourceKind::Bitable,
                space_id: None,
                folder_token: None,
                app_token: None,
                table_id: None,
                project_key: None,
                work_item_type: None,
                page_size: 10,
                max_pages: 1,
                cursor: SyncCursor::default(),
            },
        )
        .await;
        assert!(matches!(
            missing_params,
            Err(crate::client::FeishuClientError::InvalidInput(_))
        ));
        Ok(())
    }
}
