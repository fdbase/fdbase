//! Wire v2 JSON-RPC 2.0 external plugin hub with dynamic tool registration,
//! HTTP/channel RPC dispatch, cancellation, and automatic LIFO zero-zombie cleanup on disconnect.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_proto::serde_json::{self, Value, json};
use fdbase_proto::{AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock, mpsc, oneshot};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::manifest::ManifestV2;
use crate::tools::{BoxFuture, ToolHandler, ToolRegistry};

/// JSON-RPC version mandated by Wire v2.
pub const WIRE_JSONRPC_VERSION: &str = "2.0";
/// Default timeout for remote Wire v2 RPC calls (`tool.invoke`, `http.invoke`, `channel.outbound`).
pub const DEFAULT_WIRE_TOOL_TIMEOUT_SECS: u64 = 30;
/// Hard ceiling for a single Wire v2 WebSocket frame / message (16 MiB).
pub const MAX_WIRE_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// Maximum allowed event recursion depth for `channel.*` inbound events (anti-event-storm).
pub const WIRE_MAX_EVENT_DEPTH: u32 = 3;

const fn default_true() -> bool {
    true
}

/// Canonical correlation key for JSON-RPC 2.0 `id` values so numeric `1` and string `"1"`
/// remain distinct while echoing the exact original JSON value type on replies.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum WireIdKey {
    Num(i64),
    U64(u64),
    Str(String),
}

impl WireIdKey {
    fn from_value(value: &Value) -> Result<Self, AppError> {
        match value {
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Ok(Self::Num(i))
                } else if let Some(u) = n.as_u64() {
                    Ok(Self::U64(u))
                } else {
                    Err(AppError::BadRequest(
                        "invalid JSON-RPC id: floating-point numbers are not allowed".into(),
                    ))
                }
            }
            Value::String(s) => Ok(Self::Str(s.clone())),
            _ => Err(AppError::BadRequest(
                "invalid JSON-RPC id: must be a string or integer".into(),
            )),
        }
    }
}

/// JSON-RPC 2.0 error object carried inside [`WireFrame`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireRpcError {
    pub code: i32,
    pub message: String,
}

/// Wire v2 JSON-RPC 2.0 envelope exchanged over WebSocket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireFrame {
    pub jsonrpc: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<WireRpcError>,
}

impl WireFrame {
    /// Constructs a JSON-RPC 2.0 request frame expecting a correlated response.
    #[must_use]
    pub fn request(id: impl Into<Value>, method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: WIRE_JSONRPC_VERSION.to_string(),
            id: Some(id.into()),
            method: Some(method.into()),
            params: Some(params),
            result: None,
            error: None,
        }
    }

    /// Constructs a JSON-RPC 2.0 notification frame (no `id`, no response expected).
    #[must_use]
    pub fn notification(method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: WIRE_JSONRPC_VERSION.to_string(),
            id: None,
            method: Some(method.into()),
            params: Some(params),
            result: None,
            error: None,
        }
    }

    /// Constructs a JSON-RPC 2.0 success response frame.
    #[must_use]
    pub fn ok_result(id: Option<Value>, result: Value) -> Self {
        Self {
            jsonrpc: WIRE_JSONRPC_VERSION.to_string(),
            id,
            method: None,
            params: None,
            result: Some(result),
            error: None,
        }
    }

    /// Constructs a JSON-RPC 2.0 error response frame.
    #[must_use]
    pub fn err_result(id: Option<Value>, code: i32, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: WIRE_JSONRPC_VERSION.to_string(),
            id,
            method: None,
            params: None,
            result: None,
            error: Some(WireRpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

/// Parameters for `plugin.register` (and legacy alias `wire.register`) sent by an external plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireRegisterParams {
    #[serde(alias = "plugin_slug")]
    pub plugin_id: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub tools: Vec<ToolDescriptor>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub manifest: Option<ManifestV2>,
}

/// Parameters for `rpc.cancel` sent in either direction to cancel an in-flight RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireRpcCancelParams {
    pub id: Value,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Parameters for `tool.invoke` sent from server to external plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireToolInvokeParams {
    pub tool_name: String,
    pub space_id: SpaceId,
    pub arguments: Value,
}

/// Parameters for `tool.result` sent from external plugin back to server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireToolResultParams {
    #[serde(default)]
    pub tool_name: Option<String>,
    pub ok: bool,
    pub summary: String,
    #[serde(default)]
    pub result_json: Value,
}

/// Parameters for `http.invoke` proxying an HTTP request into a connected Wire v2 plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WireHttpInvokeParams {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: HashMap<String, String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
}

/// Response payload returned by a Wire v2 plugin for `http.invoke`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WireHttpInvokeResult {
    pub status: u16,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: String,
}

/// Inbound channel message event pushed from an external channel plugin (`channel.inbound`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WireChannelInboundParams {
    pub channel: String,
    pub conversation_ref: String,
    pub sender_id: String,
    #[serde(default)]
    pub sender_name: Option<String>,
    pub text: String,
    #[serde(default)]
    pub depth: u32,
    #[serde(default)]
    pub metadata: Value,
}

/// Outbound channel message dispatched from host to an external channel plugin (`channel.outbound`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WireChannelOutboundParams {
    pub channel: String,
    pub conversation_ref: String,
    pub text: String,
    #[serde(default)]
    pub reply_to: Option<String>,
    #[serde(default)]
    pub metadata: Value,
}

/// Interactive card action event pushed from an external channel plugin (`channel.card_action`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WireChannelCardActionParams {
    pub channel: String,
    pub action_id: String,
    pub actor_id: String,
    #[serde(default)]
    pub payload: Value,
}

/// Acknowledgement envelope returned for `channel.*` RPC operations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WireChannelAck {
    pub ok: bool,
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Public summary of a currently connected Wire v2 external plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WirePluginInfo {
    pub plugin_id: String,
    pub version: String,
    pub tools: Vec<String>,
    pub connected_at: DateTime<Utc>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default = "default_true")]
    pub healthy: bool,
    #[serde(default)]
    pub last_heartbeat_at: Option<DateTime<Utc>>,
}

type PendingMap = Arc<Mutex<HashMap<WireIdKey, oneshot::Sender<Result<Value, AppError>>>>>;

struct ConnectedPlugin {
    info: WirePluginInfo,
    module_id: String,
    registered_tools: Vec<String>,
    outbound_tx: mpsc::Sender<WireFrame>,
    pending: PendingMap,
}

struct WireToolProxy {
    descriptor: ToolDescriptor,
    outbound_tx: mpsc::Sender<WireFrame>,
    pending: PendingMap,
    timeout: Duration,
}

impl ToolHandler for WireToolProxy {
    fn descriptor(&self) -> ToolDescriptor {
        self.descriptor.clone()
    }

    fn execute<'a>(
        &'a self,
        _principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let tool_name = self.descriptor.name.clone();
        let outbound_tx = self.outbound_tx.clone();
        let pending = Arc::clone(&self.pending);
        let timeout = self.timeout;

        Box::pin(async move {
            let params = serde_json::to_value(WireToolInvokeParams {
                tool_name: tool_name.clone(),
                space_id,
                arguments: args,
            })
            .map_err(|err| AppError::Internal(format!("failed serializing tool.invoke: {err}")))?;

            let raw = send_correlated_rpc(
                &outbound_tx,
                &pending,
                timeout,
                "tool.invoke",
                params,
                &format!("wire tool '{tool_name}'"),
            )
            .await?;

            let parsed: WireToolResultParams = serde_json::from_value(raw).map_err(|err| {
                AppError::Internal(format!(
                    "wire tool '{tool_name}' returned malformed tool.result: {err}"
                ))
            })?;
            Ok(ToolExecutionOutput {
                tool_name: parsed.tool_name.unwrap_or(tool_name),
                ok: parsed.ok,
                summary: parsed.summary,
                result_json: parsed.result_json,
            })
        })
    }
}

async fn send_correlated_rpc(
    outbound_tx: &mpsc::Sender<WireFrame>,
    pending: &PendingMap,
    timeout: Duration,
    method: &str,
    params: Value,
    label: &str,
) -> Result<Value, AppError> {
    let correlation_id = Uuid::new_v4().to_string();
    let key = WireIdKey::Str(correlation_id.clone());
    let (tx, rx) = oneshot::channel();
    {
        let mut guard = pending.lock().await;
        guard.insert(key.clone(), tx);
    }

    let frame = WireFrame::request(correlation_id, method, params);
    if outbound_tx.send(frame).await.is_err() {
        let mut guard = pending.lock().await;
        guard.remove(&key);
        return Err(AppError::Internal(format!(
            "{label} disconnected before invoking '{method}'"
        )));
    }

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(AppError::Internal(format!(
            "{label} disconnected while executing '{method}'"
        ))),
        Err(_) => {
            let mut guard = pending.lock().await;
            guard.remove(&key);
            Err(AppError::Internal(format!(
                "{label} timed out after {}s",
                timeout.as_secs()
            )))
        }
    }
}

/// Manages active Wire v2 external plugin sessions, dynamic remote tool proxies,
/// correlated RPC routing (`tool.invoke`, `http.invoke`, `channel.*`, `rpc.cancel`),
/// and automatic LIFO cleanup on disconnect.
pub struct WireHub {
    tools: Arc<ToolRegistry>,
    plugins: RwLock<HashMap<String, ConnectedPlugin>>,
    tool_timeout: Duration,
}

impl std::fmt::Debug for WireHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WireHub")
            .field("tool_timeout", &self.tool_timeout)
            .finish_non_exhaustive()
    }
}

impl WireHub {
    /// Creates a new [`WireHub`] backed by the shared [`ToolRegistry`] with a 30s RPC timeout.
    #[must_use]
    pub fn new(tools: Arc<ToolRegistry>) -> Self {
        Self {
            tools,
            plugins: RwLock::new(HashMap::new()),
            tool_timeout: Duration::from_secs(DEFAULT_WIRE_TOOL_TIMEOUT_SECS),
        }
    }

    /// Overrides the remote RPC invocation timeout (primarily for unit tests).
    #[must_use]
    pub const fn with_timeout(mut self, timeout: Duration) -> Self {
        self.tool_timeout = timeout;
        self
    }

    /// Lists all currently connected Wire v2 external plugins sorted by `plugin_id`.
    pub async fn list_plugins(&self) -> Vec<WirePluginInfo> {
        let guard = self.plugins.read().await;
        let mut list: Vec<WirePluginInfo> = guard.values().map(|p| p.info.clone()).collect();
        list.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
        list
    }

    /// Sends a generic correlated JSON-RPC 2.0 request to a connected plugin and awaits its result.
    pub async fn call_plugin(
        &self,
        plugin_id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, AppError> {
        let (outbound_tx, pending) = {
            let guard = self.plugins.read().await;
            let plugin = guard.get(plugin_id).ok_or_else(|| {
                AppError::NotFound(format!("wire plugin '{plugin_id}' is not connected"))
            })?;
            (plugin.outbound_tx.clone(), Arc::clone(&plugin.pending))
        };

        send_correlated_rpc(
            &outbound_tx,
            &pending,
            self.tool_timeout,
            method,
            params,
            &format!("wire plugin '{plugin_id}'"),
        )
        .await
    }

    /// Sends an `http.invoke` RPC to a connected external plugin and returns the HTTP response.
    pub async fn invoke_http(
        &self,
        plugin_id: &str,
        req: WireHttpInvokeParams,
    ) -> Result<WireHttpInvokeResult, AppError> {
        let params = serde_json::to_value(req)
            .map_err(|err| AppError::Internal(format!("failed serializing http.invoke: {err}")))?;
        let raw = self.call_plugin(plugin_id, "http.invoke", params).await?;
        serde_json::from_value(raw).map_err(|err| {
            AppError::Internal(format!(
                "wire plugin '{plugin_id}' returned malformed http.invoke result: {err}"
            ))
        })
    }

    /// Sends a `channel.outbound` RPC to a connected external channel plugin.
    pub async fn dispatch_channel_outbound(
        &self,
        plugin_id: &str,
        req: WireChannelOutboundParams,
    ) -> Result<WireChannelAck, AppError> {
        let params = serde_json::to_value(req).map_err(|err| {
            AppError::Internal(format!("failed serializing channel.outbound: {err}"))
        })?;
        let raw = self
            .call_plugin(plugin_id, "channel.outbound", params)
            .await?;
        serde_json::from_value(raw).map_err(|err| {
            AppError::Internal(format!(
                "wire plugin '{plugin_id}' returned malformed channel.outbound ack: {err}"
            ))
        })
    }

    /// Cancels a pending host-to-plugin RPC locally and notifies the plugin with `rpc.cancel`.
    pub async fn cancel_rpc(
        &self,
        plugin_id: &str,
        id: impl Into<Value>,
        reason: Option<String>,
    ) -> Result<bool, AppError> {
        let id_value = id.into();
        let key = WireIdKey::from_value(&id_value)?;
        let (outbound_tx, pending) = {
            let guard = self.plugins.read().await;
            let plugin = guard.get(plugin_id).ok_or_else(|| {
                AppError::NotFound(format!("wire plugin '{plugin_id}' is not connected"))
            })?;
            (plugin.outbound_tx.clone(), Arc::clone(&plugin.pending))
        };

        let cancelled = {
            let mut guard = pending.lock().await;
            if let Some(tx) = guard.remove(&key) {
                let msg = reason
                    .as_deref()
                    .map(|r| format!("rpc cancelled: {r}"))
                    .unwrap_or_else(|| "rpc cancelled".to_string());
                let _ = tx.send(Err(AppError::BadRequest(msg)));
                true
            } else {
                false
            }
        };

        let cancel_frame = WireFrame::notification(
            "rpc.cancel",
            json!({
                "id": id_value,
                "reason": reason,
            }),
        );
        let _ = outbound_tx.send(cancel_frame).await;
        Ok(cancelled)
    }

    /// Processes one incoming JSON-RPC 2.0 [`WireFrame`] from an external plugin session.
    /// Returns an optional response [`WireFrame`] to send back over the socket.
    pub async fn handle_incoming_frame(
        &self,
        session_plugin_id: &mut Option<String>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        frame: WireFrame,
    ) -> Option<WireFrame> {
        self.handle_incoming_frame_bound(session_plugin_id, None, outbound_tx, frame)
            .await
    }

    /// Processes one incoming JSON-RPC 2.0 [`WireFrame`] with an optional `bound_plugin_id`
    /// constraint (e.g. from `?plugin_id=<slug>`) to prevent cross-slug registration hijacking.
    pub async fn handle_incoming_frame_bound(
        &self,
        session_plugin_id: &mut Option<String>,
        bound_plugin_id: Option<&str>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        frame: WireFrame,
    ) -> Option<WireFrame> {
        if frame.jsonrpc != WIRE_JSONRPC_VERSION {
            return Some(WireFrame::err_result(
                None,
                -32600,
                format!("unsupported jsonrpc version '{}'", frame.jsonrpc),
            ));
        }

        if let Some(ref id_val) = frame.id
            && let Err(err) = WireIdKey::from_value(id_val)
        {
            return Some(WireFrame::err_result(None, -32600, err.to_string()));
        }

        match frame.method.as_deref() {
            Some("plugin.register" | "wire.register") => Some(
                self.handle_register(session_plugin_id, bound_plugin_id, outbound_tx, frame)
                    .await,
            ),
            Some("plugin.health" | "wire.heartbeat") => Some(
                self.handle_health(session_plugin_id.as_deref(), frame)
                    .await,
            ),
            Some("rpc.cancel") => Some(
                self.handle_rpc_cancel(session_plugin_id.as_deref(), frame)
                    .await,
            ),
            Some("channel.inbound") => Some(
                self.handle_channel_inbound(session_plugin_id.as_deref(), frame)
                    .await,
            ),
            Some("channel.card_action") => Some(
                self.handle_channel_card_action(session_plugin_id.as_deref(), frame)
                    .await,
            ),
            Some("tool.result") => {
                self.handle_response_frame(session_plugin_id.as_deref(), frame)
                    .await;
                None
            }
            Some(unknown) => Some(WireFrame::err_result(
                frame.id,
                -32601,
                format!("method '{unknown}' not found"),
            )),
            None => {
                // Standard JSON-RPC 2.0 response frame (result or error) correlated by `id`.
                self.handle_response_frame(session_plugin_id.as_deref(), frame)
                    .await;
                None
            }
        }
    }

    /// Disconnects `plugin_id`, fails any in-flight RPCs, and unregisters all tools
    /// owned by that plugin in reverse (LIFO) order so zero zombie tools remain.
    pub async fn disconnect_plugin(&self, plugin_id: &str) -> Vec<String> {
        let removed = {
            let mut guard = self.plugins.write().await;
            guard.remove(plugin_id)
        };

        let Some(plugin) = removed else {
            return Vec::new();
        };

        // Fail all pending RPC invocations immediately.
        {
            let mut pending = plugin.pending.lock().await;
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err(AppError::Internal(format!(
                    "wire plugin '{plugin_id}' disconnected"
                ))));
            }
        }

        // Unregister tools in LIFO order, then sweep by module_id as a safety net.
        let mut unregistered = Vec::with_capacity(plugin.registered_tools.len());
        for name in plugin.registered_tools.iter().rev() {
            if self.tools.unregister(name) {
                unregistered.push(name.clone());
            }
        }
        let swept = self.tools.unregister_by_module(&plugin.module_id);
        for name in swept {
            if !unregistered.contains(&name) {
                unregistered.push(name);
            }
        }

        tracing::info!(
            plugin_id,
            unregistered_tools = ?unregistered,
            "wire plugin disconnected and cleaned up"
        );
        unregistered
    }

    async fn handle_register(
        &self,
        session_plugin_id: &mut Option<String>,
        bound_plugin_id: Option<&str>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        frame: WireFrame,
    ) -> WireFrame {
        if session_plugin_id.is_some() {
            return WireFrame::err_result(frame.id, -32600, "wire session is already registered");
        }

        let Some(raw_params) = frame.params else {
            return WireFrame::err_result(frame.id, -32602, "missing plugin.register params");
        };
        let params: WireRegisterParams = match serde_json::from_value(raw_params) {
            Ok(p) => p,
            Err(err) => {
                return WireFrame::err_result(
                    frame.id,
                    -32602,
                    format!("invalid plugin.register params: {err}"),
                );
            }
        };

        let plugin_id = params.plugin_id.trim().to_string();
        if plugin_id.is_empty() {
            return WireFrame::err_result(frame.id, -32602, "plugin_id must not be empty");
        }

        if let Some(bound) = bound_plugin_id.map(str::trim).filter(|s| !s.is_empty())
            && bound != plugin_id
        {
            return WireFrame::err_result(
                frame.id,
                -32003,
                format!(
                    "cross-slug registration forbidden: session bound to '{bound}', got '{plugin_id}'"
                ),
            );
        }

        let mut version = params.version.trim().to_string();
        let mut tools_to_register = params.tools;
        let mut capabilities = params.capabilities;

        if let Some(manifest) = params.manifest {
            if let Err(err) = manifest.validate() {
                return WireFrame::err_result(frame.id, -32602, format!("invalid manifest: {err}"));
            }
            if manifest.slug != plugin_id && manifest.id != plugin_id {
                return WireFrame::err_result(
                    frame.id,
                    -32602,
                    format!(
                        "manifest slug '{}' / id '{}' does not match plugin_id '{plugin_id}'",
                        manifest.slug, manifest.id
                    ),
                );
            }
            if version.is_empty() {
                version = manifest.version;
            }
            if tools_to_register.is_empty() && !manifest.tools.is_empty() {
                tools_to_register = manifest.tools;
            }
            if capabilities.is_empty() && !manifest.capabilities.is_empty() {
                capabilities = manifest.capabilities;
            }
        }

        let module_id = format!("wire:{plugin_id}");
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));

        let mut plugins_guard = self.plugins.write().await;
        if plugins_guard.contains_key(&plugin_id) {
            return WireFrame::err_result(
                frame.id,
                -32009,
                format!("plugin '{plugin_id}' is already connected"),
            );
        }

        let mut registered_tools: Vec<String> = Vec::with_capacity(tools_to_register.len());
        for mut descriptor in tools_to_register {
            descriptor.module_id = module_id.clone();
            let tool_name = descriptor.name.trim().to_string();
            descriptor.name = tool_name.clone();

            let proxy = Arc::new(WireToolProxy {
                descriptor,
                outbound_tx: outbound_tx.clone(),
                pending: Arc::clone(&pending),
                timeout: self.tool_timeout,
            });
            if let Err(err) = self.tools.register(proxy) {
                // Roll back previously registered tools in LIFO order.
                for prev in registered_tools.iter().rev() {
                    let _ = self.tools.unregister(prev);
                }
                return WireFrame::err_result(
                    frame.id,
                    -32000,
                    format!("failed registering tool '{tool_name}': {err}"),
                );
            }
            registered_tools.push(tool_name);
        }

        let now = Utc::now();
        let info = WirePluginInfo {
            plugin_id: plugin_id.clone(),
            version,
            tools: registered_tools.clone(),
            connected_at: now,
            capabilities,
            healthy: true,
            last_heartbeat_at: Some(now),
        };
        plugins_guard.insert(
            plugin_id.clone(),
            ConnectedPlugin {
                info: info.clone(),
                module_id,
                registered_tools,
                outbound_tx: outbound_tx.clone(),
                pending,
            },
        );
        drop(plugins_guard);

        *session_plugin_id = Some(plugin_id.clone());
        tracing::info!(
            plugin_id = %plugin_id,
            tools = ?info.tools,
            capabilities = ?info.capabilities,
            "wire plugin registered"
        );

        WireFrame::ok_result(
            frame.id,
            json!({
                "registered": true,
                "plugin_id": info.plugin_id,
                "version": info.version,
                "tools": info.tools,
                "capabilities": info.capabilities,
            }),
        )
    }

    async fn handle_health(&self, session_plugin_id: Option<&str>, frame: WireFrame) -> WireFrame {
        let now = Utc::now();
        if let Some(plugin_id) = session_plugin_id {
            let mut guard = self.plugins.write().await;
            if let Some(plugin) = guard.get_mut(plugin_id) {
                plugin.info.last_heartbeat_at = Some(now);
                plugin.info.healthy = true;
            }
        }
        WireFrame::ok_result(
            frame.id,
            json!({
                "ok": true,
                "plugin_id": session_plugin_id,
                "timestamp": now.to_rfc3339(),
            }),
        )
    }

    async fn handle_rpc_cancel(
        &self,
        session_plugin_id: Option<&str>,
        frame: WireFrame,
    ) -> WireFrame {
        let Some(raw_params) = frame.params else {
            return WireFrame::err_result(frame.id, -32602, "missing rpc.cancel params");
        };
        let params: WireRpcCancelParams = match serde_json::from_value(raw_params) {
            Ok(p) => p,
            Err(err) => {
                return WireFrame::err_result(
                    frame.id,
                    -32602,
                    format!("invalid rpc.cancel params: {err}"),
                );
            }
        };
        let key = match WireIdKey::from_value(&params.id) {
            Ok(k) => k,
            Err(err) => return WireFrame::err_result(frame.id, -32602, err.to_string()),
        };

        let mut cancelled = false;
        if let Some(plugin_id) = session_plugin_id {
            let pending = {
                let guard = self.plugins.read().await;
                guard.get(plugin_id).map(|p| Arc::clone(&p.pending))
            };
            if let Some(pending) = pending {
                let sender = {
                    let mut guard = pending.lock().await;
                    guard.remove(&key)
                };
                if let Some(tx) = sender {
                    let msg = params
                        .reason
                        .as_deref()
                        .map(|r| format!("rpc cancelled: {r}"))
                        .unwrap_or_else(|| "rpc cancelled".to_string());
                    let _ = tx.send(Err(AppError::BadRequest(msg)));
                    cancelled = true;
                }
            }
        }

        WireFrame::ok_result(frame.id, json!({ "cancelled": cancelled }))
    }

    async fn handle_channel_inbound(
        &self,
        session_plugin_id: Option<&str>,
        frame: WireFrame,
    ) -> WireFrame {
        let Some(plugin_id) = session_plugin_id else {
            return WireFrame::err_result(
                frame.id,
                -32001,
                "plugin must register before emitting channel.inbound",
            );
        };
        let Some(raw_params) = frame.params else {
            return WireFrame::err_result(frame.id, -32602, "missing channel.inbound params");
        };
        let params: WireChannelInboundParams = match serde_json::from_value(raw_params) {
            Ok(p) => p,
            Err(err) => {
                return WireFrame::err_result(
                    frame.id,
                    -32602,
                    format!("invalid channel.inbound params: {err}"),
                );
            }
        };
        if params.depth > WIRE_MAX_EVENT_DEPTH {
            return WireFrame::err_result(
                frame.id,
                -32010,
                format!(
                    "channel.inbound depth {} exceeds anti-storm limit {WIRE_MAX_EVENT_DEPTH}",
                    params.depth
                ),
            );
        }

        let message_id = Uuid::new_v4().to_string();
        tracing::debug!(
            plugin_id,
            channel = %params.channel,
            conversation_ref = %params.conversation_ref,
            sender_id = %params.sender_id,
            depth = params.depth,
            message_id = %message_id,
            "accepted channel.inbound event"
        );
        WireFrame::ok_result(
            frame.id,
            json!(WireChannelAck {
                ok: true,
                message_id: Some(message_id),
                error: None,
            }),
        )
    }

    async fn handle_channel_card_action(
        &self,
        session_plugin_id: Option<&str>,
        frame: WireFrame,
    ) -> WireFrame {
        let Some(plugin_id) = session_plugin_id else {
            return WireFrame::err_result(
                frame.id,
                -32001,
                "plugin must register before emitting channel.card_action",
            );
        };
        let Some(raw_params) = frame.params else {
            return WireFrame::err_result(frame.id, -32602, "missing channel.card_action params");
        };
        let params: WireChannelCardActionParams = match serde_json::from_value(raw_params) {
            Ok(p) => p,
            Err(err) => {
                return WireFrame::err_result(
                    frame.id,
                    -32602,
                    format!("invalid channel.card_action params: {err}"),
                );
            }
        };
        if let Some(depth) = params.payload.get("depth").and_then(Value::as_u64)
            && depth > u64::from(WIRE_MAX_EVENT_DEPTH)
        {
            return WireFrame::err_result(
                frame.id,
                -32010,
                format!(
                    "channel.card_action depth {depth} exceeds anti-storm limit {WIRE_MAX_EVENT_DEPTH}"
                ),
            );
        }

        let message_id = Uuid::new_v4().to_string();
        tracing::debug!(
            plugin_id,
            channel = %params.channel,
            action_id = %params.action_id,
            actor_id = %params.actor_id,
            message_id = %message_id,
            "accepted channel.card_action event"
        );
        WireFrame::ok_result(
            frame.id,
            json!(WireChannelAck {
                ok: true,
                message_id: Some(message_id),
                error: None,
            }),
        )
    }

    async fn handle_response_frame(&self, session_plugin_id: Option<&str>, frame: WireFrame) {
        let Some(plugin_id) = session_plugin_id else {
            return;
        };
        let Some(ref raw_id) = frame.id else {
            return;
        };
        let Ok(key) = WireIdKey::from_value(raw_id) else {
            return;
        };

        let pending = {
            let guard = self.plugins.read().await;
            guard.get(plugin_id).map(|p| Arc::clone(&p.pending))
        };
        let Some(pending) = pending else {
            return;
        };

        let sender = {
            let mut guard = pending.lock().await;
            guard.remove(&key)
        };
        let Some(tx) = sender else {
            return;
        };

        if let Some(rpc_err) = frame.error {
            let _ = tx.send(Err(AppError::Internal(format!(
                "wire plugin '{plugin_id}' error ({}): {}",
                rpc_err.code, rpc_err.message
            ))));
            return;
        }

        let payload = frame.params.or(frame.result).unwrap_or(Value::Null);
        let _ = tx.send(Ok(payload));
    }
}

#[cfg(test)]
mod tests {
    use fdbase_proto::{OrgId, Role, SessionId, ToolRiskLevel, UserId};

    use super::*;
    use crate::manifest::{
        MANIFEST_SCHEMA_VERSION_V2, PermissionsSpec, RuntimeSpec, RuntimeTier, TransportType,
    };

    fn test_principal() -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    fn sample_manifest(slug: &str) -> ManifestV2 {
        let mut name = HashMap::new();
        name.insert("en".to_string(), "Sample Plugin".to_string());
        ManifestV2 {
            schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
            id: format!("com.fdbase.{slug}"),
            slug: slug.to_string(),
            version: "2.1.0".to_string(),
            name,
            description: None,
            license: "Apache-2.0".to_string(),
            runtime: RuntimeSpec {
                tier: RuntimeTier::Sidecar,
                transport: TransportType::ReverseWs,
                endpoint: None,
                healthcheck: None,
                rpc_timeout_sec: Some(15),
            },
            permissions: PermissionsSpec {
                required_role: Some("admin".to_string()),
                scopes: vec![],
                egress_domains: vec!["open.feishu.cn".to_string()],
            },
            vault_secrets: Vec::new(),
            events: None,
            public_routes: Vec::new(),
            resources: None,
            capabilities: vec!["channel".to_string(), "http".to_string()],
            tools: vec![ToolDescriptor {
                name: format!("{slug}_ping"),
                module_id: slug.to_string(),
                description: "Ping tool from manifest".to_string(),
                risk_level: ToolRiskLevel::ReadOnly,
                parameters_schema: json!({"type": "object"}),
            }],
        }
    }

    #[tokio::test]
    async fn wire_hub_register_invoke_and_lifo_disconnect_cleanup()
    -> Result<(), Box<dyn std::error::Error>> {
        let tools = Arc::new(ToolRegistry::new());
        let hub = Arc::new(WireHub::new(Arc::clone(&tools)).with_timeout(Duration::from_secs(5)));

        let (out_tx, mut out_rx) = mpsc::channel::<WireFrame>(16);
        let mut session_id = None;

        let reg_frame = WireFrame::request(
            "req-1",
            "wire.register",
            json!({
                "plugin_id": "feishu-connector",
                "version": "1.2.0",
                "tools": [
                    {
                        "name": "feishu_search",
                        "module_id": "ignored",
                        "description": "Search Feishu docs",
                        "risk_level": "read_only",
                        "parameters_schema": {"type": "object"}
                    },
                    {
                        "name": "feishu_send",
                        "module_id": "ignored",
                        "description": "Send Feishu message",
                        "risk_level": "write_requires_approval",
                        "parameters_schema": {"type": "object"}
                    }
                ]
            }),
        );

        let ack = hub
            .handle_incoming_frame(&mut session_id, &out_tx, reg_frame)
            .await
            .ok_or("expected register ack")?;
        assert!(ack.error.is_none());
        assert_eq!(ack.id, Some(json!("req-1")));
        assert_eq!(session_id.as_deref(), Some("feishu-connector"));
        assert_eq!(hub.list_plugins().await.len(), 1);
        assert!(tools.get("feishu_search").is_some());
        assert!(tools.get("feishu_send").is_some());

        // Spawn invocation via ToolRegistry and answer it via Wire v2 `tool.result`
        let tools_clone = Arc::clone(&tools);
        let principal = test_principal();
        let space_id = SpaceId::new();
        let invoke_task = tokio::spawn(async move {
            tools_clone
                .execute_read_only("feishu_search", &principal, space_id, json!({"q": "kpi"}))
                .await
        });

        let invoke_frame = out_rx.recv().await.ok_or("expected tool.invoke frame")?;
        assert_eq!(invoke_frame.method.as_deref(), Some("tool.invoke"));
        let corr_id = invoke_frame.id.ok_or("expected correlation id")?;

        let result_frame = WireFrame::request(
            corr_id,
            "tool.result",
            json!({
                "tool_name": "feishu_search",
                "ok": true,
                "summary": "Found 2 docs",
                "result_json": {"count": 2}
            }),
        );
        let none_ack = hub
            .handle_incoming_frame(&mut session_id, &out_tx, result_frame)
            .await;
        assert!(none_ack.is_none());

        let output = invoke_task.await??;
        assert!(output.ok);
        assert_eq!(output.summary, "Found 2 docs");
        assert_eq!(output.result_json, json!({"count": 2}));

        // Disconnect removes tools in LIFO order with zero zombies left
        let removed = hub.disconnect_plugin("feishu-connector").await;
        assert_eq!(removed, vec!["feishu_send", "feishu_search"]);
        assert!(tools.get("feishu_search").is_none());
        assert!(tools.get("feishu_send").is_none());
        assert!(hub.list_plugins().await.is_empty());

        Ok(())
    }

    #[tokio::test]
    async fn wire_hub_supports_numeric_and_string_ids_and_rejects_invalid_id_types()
    -> Result<(), Box<dyn std::error::Error>> {
        let tools = Arc::new(ToolRegistry::new());
        let hub = WireHub::new(tools);
        let (out_tx, _out_rx) = mpsc::channel::<WireFrame>(8);
        let mut session_id = None;

        // Numeric ID echoes exact JSON number
        let num_health = WireFrame::request(json!(42), "plugin.health", json!({}));
        let num_ack = hub
            .handle_incoming_frame(&mut session_id, &out_tx, num_health)
            .await
            .ok_or("expected numeric ack")?;
        assert!(num_ack.error.is_none());
        assert_eq!(num_ack.id, Some(json!(42)));

        // String ID echoes exact JSON string
        let str_health = WireFrame::request(json!("req-1"), "plugin.health", json!({}));
        let str_ack = hub
            .handle_incoming_frame(&mut session_id, &out_tx, str_health)
            .await
            .ok_or("expected string ack")?;
        assert!(str_ack.error.is_none());
        assert_eq!(str_ack.id, Some(json!("req-1")));

        // Boolean/array/object IDs are rejected with -32600
        for bad_id in [json!(true), json!([1, 2]), json!({"a": 1})] {
            let bad_frame = WireFrame::request(bad_id, "plugin.health", json!({}));
            let err_ack = hub
                .handle_incoming_frame(&mut session_id, &out_tx, bad_frame)
                .await
                .ok_or("expected error ack")?;
            assert_eq!(err_ack.error.as_ref().map(|e| e.code), Some(-32600));
        }

        // WireIdKey distinguishes numeric 1 from string "1"
        assert_ne!(
            WireIdKey::from_value(&json!(1))?,
            WireIdKey::from_value(&json!("1"))?
        );
        Ok(())
    }

    #[tokio::test]
    async fn wire_hub_plugin_register_manifest_validation_and_cross_slug_hijack()
    -> Result<(), Box<dyn std::error::Error>> {
        let tools = Arc::new(ToolRegistry::new());
        let hub = WireHub::new(Arc::clone(&tools));
        let (out_tx, _out_rx) = mpsc::channel::<WireFrame>(8);
        let mut session_id = None;

        // Cross-slug hijack rejected with -32003
        let hijack_frame = WireFrame::request(
            json!(1),
            "plugin.register",
            json!({
                "plugin_slug": "evil-plugin",
                "version": "1.0.0"
            }),
        );
        let hijack_ack = hub
            .handle_incoming_frame_bound(
                &mut session_id,
                Some("trusted-plugin"),
                &out_tx,
                hijack_frame,
            )
            .await
            .ok_or("expected hijack error")?;
        assert_eq!(hijack_ack.error.as_ref().map(|e| e.code), Some(-32003));
        assert!(session_id.is_none());

        // Invalid manifest rejected with -32602
        let mut bad_manifest = sample_manifest("trusted-plugin");
        bad_manifest.permissions.egress_domains = vec!["169.254.169.254".to_string()];
        let bad_manifest_frame = WireFrame::request(
            json!(2),
            "plugin.register",
            json!({
                "plugin_id": "trusted-plugin",
                "manifest": bad_manifest
            }),
        );
        let bad_ack = hub
            .handle_incoming_frame_bound(
                &mut session_id,
                Some("trusted-plugin"),
                &out_tx,
                bad_manifest_frame,
            )
            .await
            .ok_or("expected manifest validation error")?;
        assert_eq!(bad_ack.error.as_ref().map(|e| e.code), Some(-32602));
        assert!(session_id.is_none());

        // Valid manifest merges version, tools, and capabilities
        let valid_manifest = sample_manifest("trusted-plugin");
        let ok_frame = WireFrame::request(
            json!(3),
            "plugin.register",
            json!({
                "plugin_id": "trusted-plugin",
                "manifest": valid_manifest
            }),
        );
        let ok_ack = hub
            .handle_incoming_frame_bound(&mut session_id, Some("trusted-plugin"), &out_tx, ok_frame)
            .await
            .ok_or("expected ok register ack")?;
        assert!(ok_ack.error.is_none());
        assert_eq!(ok_ack.id, Some(json!(3)));
        assert_eq!(session_id.as_deref(), Some("trusted-plugin"));
        assert!(tools.get("trusted-plugin_ping").is_some());

        let plugins = hub.list_plugins().await;
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0].version, "2.1.0");
        assert_eq!(plugins[0].capabilities, vec!["channel", "http"]);
        assert!(plugins[0].healthy);
        assert!(plugins[0].last_heartbeat_at.is_some());

        // plugin.health updates heartbeat
        let health_ack = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::request(json!(4), "plugin.health", json!({})),
            )
            .await
            .ok_or("expected health ack")?;
        assert!(health_ack.error.is_none());
        assert_eq!(
            health_ack.result.as_ref().and_then(|v| v.get("plugin_id")),
            Some(&json!("trusted-plugin"))
        );

        Ok(())
    }

    #[tokio::test]
    async fn wire_hub_http_invoke_channel_rpc_and_cancel() -> Result<(), Box<dyn std::error::Error>>
    {
        let tools = Arc::new(ToolRegistry::new());
        let hub = Arc::new(WireHub::new(tools).with_timeout(Duration::from_secs(5)));
        let (out_tx, mut out_rx) = mpsc::channel::<WireFrame>(16);
        let mut session_id = None;

        let _ = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::request(
                    json!(10),
                    "plugin.register",
                    json!({
                        "plugin_id": "feishu-bot",
                        "version": "1.0.0",
                        "capabilities": ["http", "channel"]
                    }),
                ),
            )
            .await;

        // 1. http.invoke roundtrip via standard JSON-RPC response frame
        let hub_http = Arc::clone(&hub);
        let http_task = tokio::spawn(async move {
            hub_http
                .invoke_http(
                    "feishu-bot",
                    WireHttpInvokeParams {
                        method: "POST".to_string(),
                        path: "/webhook".to_string(),
                        query: HashMap::new(),
                        headers: HashMap::new(),
                        body: Some("{\"ping\":true}".to_string()),
                    },
                )
                .await
        });

        let http_req = out_rx.recv().await.ok_or("expected http.invoke frame")?;
        assert_eq!(http_req.method.as_deref(), Some("http.invoke"));
        let _ = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::ok_result(
                    http_req.id,
                    json!({
                        "status": 200,
                        "headers": {"content-type": "application/json"},
                        "body": "{\"pong\":true}"
                    }),
                ),
            )
            .await;
        let http_res = http_task.await??;
        assert_eq!(http_res.status, 200);
        assert_eq!(http_res.body, "{\"pong\":true}");

        // 2. channel.inbound accepted within depth limit and rejected above depth 3
        let inbound_ok = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::request(
                    json!("in-1"),
                    "channel.inbound",
                    json!({
                        "channel": "feishu",
                        "conversation_ref": "oc_123",
                        "sender_id": "ou_1",
                        "text": "hello",
                        "depth": 3
                    }),
                ),
            )
            .await
            .ok_or("expected channel.inbound ack")?;
        assert!(inbound_ok.error.is_none());
        assert_eq!(
            inbound_ok.result.as_ref().and_then(|v| v.get("ok")),
            Some(&json!(true))
        );

        let inbound_storm = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::request(
                    json!("in-2"),
                    "channel.inbound",
                    json!({
                        "channel": "feishu",
                        "conversation_ref": "oc_123",
                        "sender_id": "ou_1",
                        "text": "loop",
                        "depth": 4
                    }),
                ),
            )
            .await
            .ok_or("expected anti-storm error")?;
        assert_eq!(inbound_storm.error.as_ref().map(|e| e.code), Some(-32010));

        // 3. channel.card_action accepted
        let card_ack = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::request(
                    json!("card-1"),
                    "channel.card_action",
                    json!({
                        "channel": "feishu",
                        "action_id": "approve_deploy",
                        "actor_id": "ou_admin",
                        "payload": {"approval_id": "ap_1"}
                    }),
                ),
            )
            .await
            .ok_or("expected card_action ack")?;
        assert!(card_ack.error.is_none());
        assert_eq!(
            card_ack.result.as_ref().and_then(|v| v.get("ok")),
            Some(&json!(true))
        );

        // 4. channel.outbound roundtrip
        let hub_out = Arc::clone(&hub);
        let out_task = tokio::spawn(async move {
            hub_out
                .dispatch_channel_outbound(
                    "feishu-bot",
                    WireChannelOutboundParams {
                        channel: "feishu".to_string(),
                        conversation_ref: "oc_123".to_string(),
                        text: "Deployed!".to_string(),
                        reply_to: None,
                        metadata: json!({}),
                    },
                )
                .await
        });
        let out_req = out_rx
            .recv()
            .await
            .ok_or("expected channel.outbound frame")?;
        assert_eq!(out_req.method.as_deref(), Some("channel.outbound"));
        let _ = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::ok_result(out_req.id, json!({"ok": true, "message_id": "om_999"})),
            )
            .await;
        let ack = out_task.await??;
        assert!(ack.ok);
        assert_eq!(ack.message_id.as_deref(), Some("om_999"));

        // 5. rpc.cancel cancels an in-flight call immediately
        let hub_cancel = Arc::clone(&hub);
        let cancel_task = tokio::spawn(async move {
            hub_cancel
                .call_plugin(
                    "feishu-bot",
                    "http.invoke",
                    json!({"method": "GET", "path": "/slow"}),
                )
                .await
        });
        let pending_req = out_rx.recv().await.ok_or("expected pending frame")?;
        let pending_id = pending_req.id.ok_or("expected pending id")?;
        let cancel_ack = hub
            .handle_incoming_frame(
                &mut session_id,
                &out_tx,
                WireFrame::request(
                    json!("cancel-1"),
                    "rpc.cancel",
                    json!({"id": pending_id, "reason": "user aborted"}),
                ),
            )
            .await
            .ok_or("expected rpc.cancel ack")?;
        assert_eq!(
            cancel_ack.result.as_ref().and_then(|v| v.get("cancelled")),
            Some(&json!(true))
        );
        let cancel_err = cancel_task.await?;
        assert!(matches!(
            cancel_err,
            Err(AppError::BadRequest(ref m)) if m.contains("rpc cancelled")
        ));

        Ok(())
    }

    #[tokio::test]
    async fn wire_hub_tool_invocation_times_out_cleanly() -> Result<(), Box<dyn std::error::Error>>
    {
        let tools = Arc::new(ToolRegistry::new());
        let hub =
            Arc::new(WireHub::new(Arc::clone(&tools)).with_timeout(Duration::from_millis(80)));

        let (out_tx, _out_rx) = mpsc::channel::<WireFrame>(16);
        let mut session_id = None;
        let reg_frame = WireFrame::request(
            "req-timeout",
            "wire.register",
            json!({
                "plugin_id": "slow-plugin",
                "version": "0.1.0",
                "tools": [{
                    "name": "slow_tool",
                    "module_id": "slow",
                    "description": "Never responds",
                    "risk_level": ToolRiskLevel::ReadOnly,
                    "parameters_schema": {"type": "object"}
                }]
            }),
        );
        let _ = hub
            .handle_incoming_frame(&mut session_id, &out_tx, reg_frame)
            .await;

        let err = tools
            .execute_read_only("slow_tool", &test_principal(), SpaceId::new(), json!({}))
            .await;
        assert!(matches!(err, Err(AppError::Internal(ref m)) if m.contains("timed out")));
        Ok(())
    }
}
