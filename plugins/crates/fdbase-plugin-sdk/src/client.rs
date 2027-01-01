//! Async Wire v2 WebSocket client, dispatcher, reconnect loop, and host RPC handle.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{Mutex, RwLock, mpsc, oneshot};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_util::sync::CancellationToken;

use crate::error::SdkError;
use crate::manifest::ManifestV2;
use crate::protocol::{
    MAX_WIRE_FRAME_BYTES, ToolDescriptor, WIRE_JSONRPC_VERSION, WIRE_MAX_EVENT_DEPTH,
    WireChannelAck, WireChannelCardActionParams, WireChannelInboundParams,
    WireChannelOutboundParams, WireFrame, WireHttpInvokeParams, WireHttpInvokeResult, WireIdKey,
    WireRegisterParams, WireRpcCancelParams, WireToolInvokeParams, WireToolResultParams, rpc_code,
};

/// Header carrying the plugin authentication token during the WebSocket upgrade.
pub const PLUGIN_TOKEN_HEADER: &str = "x-fdbase-plugin-token";

/// Boxed `Send + 'static` future returned by async plugin handlers.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// Async handler for `tool.invoke` requests from the host.
pub type ToolFn = Arc<
    dyn Fn(
            WireToolInvokeParams,
            CancellationToken,
        ) -> BoxFuture<Result<WireToolResultParams, SdkError>>
        + Send
        + Sync,
>;

/// Async handler for `http.invoke` requests from the host.
pub type HttpFn = Arc<
    dyn Fn(
            WireHttpInvokeParams,
            CancellationToken,
        ) -> BoxFuture<Result<WireHttpInvokeResult, SdkError>>
        + Send
        + Sync,
>;

/// Async handler for `channel.outbound` requests from the host.
pub type ChannelOutboundFn = Arc<
    dyn Fn(
            WireChannelOutboundParams,
            CancellationToken,
        ) -> BoxFuture<Result<WireChannelAck, SdkError>>
        + Send
        + Sync,
>;

/// Async handler for `plugin.health` probes from the host.
pub type HealthFn = Arc<dyn Fn() -> BoxFuture<Result<Value, SdkError>> + Send + Sync>;

/// Configuration for [`WireClient`].
#[derive(Debug, Clone)]
pub struct WireClientConfig {
    pub endpoint: String,
    pub token: String,
    pub plugin_id: String,
    pub version: String,
    pub manifest: Option<ManifestV2>,
    pub capabilities: Vec<String>,
    pub heartbeat_interval: Duration,
    pub handshake_timeout: Duration,
    pub max_frame_bytes: usize,
    pub reconnect_initial_delay: Duration,
    pub reconnect_max_delay: Duration,
}

impl WireClientConfig {
    /// Creates a new configuration with safe production defaults.
    #[must_use]
    pub fn new(
        endpoint: impl Into<String>,
        token: impl Into<String>,
        plugin_id: impl Into<String>,
        version: impl Into<String>,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            token: token.into(),
            plugin_id: plugin_id.into(),
            version: version.into(),
            manifest: None,
            capabilities: Vec::new(),
            heartbeat_interval: Duration::from_secs(15),
            handshake_timeout: Duration::from_secs(10),
            max_frame_bytes: MAX_WIRE_FRAME_BYTES,
            reconnect_initial_delay: Duration::from_secs(1),
            reconnect_max_delay: Duration::from_secs(30),
        }
    }

    /// Returns the effective frame limit capped at [`MAX_WIRE_FRAME_BYTES`].
    #[must_use]
    pub fn effective_max_frame_bytes(&self) -> usize {
        self.max_frame_bytes.clamp(1024, MAX_WIRE_FRAME_BYTES)
    }
}

struct RegisteredTool {
    descriptor: ToolDescriptor,
    handler: ToolFn,
}

type PendingHostCalls = Arc<Mutex<HashMap<WireIdKey, oneshot::Sender<Result<Value, SdkError>>>>>;
type InFlightTasks = Arc<Mutex<HashMap<WireIdKey, CancellationToken>>>;

struct ActiveSession {
    outbound_tx: mpsc::Sender<WireFrame>,
    pending_host_calls: PendingHostCalls,
    next_id: AtomicU64,
}

impl ActiveSession {
    fn next_request_id(&self) -> (Value, WireIdKey) {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed);
        let id_str = format!("sdk-{seq}");
        let key = WireIdKey::Str(id_str.clone());
        (Value::String(id_str), key)
    }

    async fn call_host(
        &self,
        method: impl Into<String>,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, SdkError> {
        let (id_val, key) = self.next_request_id();
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending_host_calls.lock().await;
            guard.insert(key.clone(), tx);
        }

        let frame = WireFrame::request(id_val, method, params);
        if self.outbound_tx.send(frame).await.is_err() {
            let mut guard = self.pending_host_calls.lock().await;
            guard.remove(&key);
            return Err(SdkError::Transport(
                "wire session closed before sending host RPC".to_string(),
            ));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(SdkError::Transport(
                "wire session closed while awaiting host RPC response".to_string(),
            )),
            Err(_) => {
                let mut guard = self.pending_host_calls.lock().await;
                guard.remove(&key);
                Err(SdkError::Timeout(format!(
                    "host RPC timed out after {}ms",
                    timeout.as_millis()
                )))
            }
        }
    }
}

/// Cloneable handle allowing plugin code to invoke Host RPCs on the active Wire v2 session.
#[derive(Clone)]
pub struct WireHandle {
    session: Arc<RwLock<Option<Arc<ActiveSession>>>>,
    default_timeout: Duration,
}

impl std::fmt::Debug for WireHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WireHandle")
            .field("default_timeout", &self.default_timeout)
            .finish_non_exhaustive()
    }
}

impl WireHandle {
    /// Invokes an arbitrary JSON-RPC 2.0 method on the connected FDBase host.
    pub async fn call_host(
        &self,
        method: impl Into<String>,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, SdkError> {
        let active = {
            let guard = self.session.read().await;
            guard.clone()
        }
        .ok_or_else(|| SdkError::Transport("wire session is not connected".to_string()))?;

        active
            .call_host(method, params, timeout.unwrap_or(self.default_timeout))
            .await
    }

    /// Sends a `channel.inbound` event to the host and returns its [`WireChannelAck`].
    pub async fn send_channel_inbound(
        &self,
        params: WireChannelInboundParams,
    ) -> Result<WireChannelAck, SdkError> {
        if params.depth > WIRE_MAX_EVENT_DEPTH {
            return Err(SdkError::Protocol(format!(
                "channel.inbound depth {} exceeds max {WIRE_MAX_EVENT_DEPTH}",
                params.depth
            )));
        }
        let payload = serde_json::to_value(params)
            .map_err(|err| SdkError::Protocol(format!("serialize channel.inbound: {err}")))?;
        let resp = self.call_host("channel.inbound", payload, None).await?;
        serde_json::from_value(resp)
            .map_err(|err| SdkError::Protocol(format!("parse channel.inbound ack: {err}")))
    }

    /// Sends a `channel.card_action` event to the host and returns its [`WireChannelAck`].
    pub async fn send_channel_card_action(
        &self,
        params: WireChannelCardActionParams,
    ) -> Result<WireChannelAck, SdkError> {
        let payload = serde_json::to_value(params)
            .map_err(|err| SdkError::Protocol(format!("serialize channel.card_action: {err}")))?;
        let resp = self.call_host("channel.card_action", payload, None).await?;
        serde_json::from_value(resp)
            .map_err(|err| SdkError::Protocol(format!("parse channel.card_action ack: {err}")))
    }
}

/// Builder for constructing a validated [`WireClient`].
pub struct WireClientBuilder {
    config: WireClientConfig,
    tools: HashMap<String, RegisteredTool>,
    http_handler: Option<HttpFn>,
    channel_outbound_handler: Option<ChannelOutboundFn>,
    health_handler: Option<HealthFn>,
}

impl WireClientBuilder {
    /// Creates a new builder from [`WireClientConfig`].
    #[must_use]
    pub fn new(config: WireClientConfig) -> Self {
        Self {
            config,
            tools: HashMap::new(),
            http_handler: None,
            channel_outbound_handler: None,
            health_handler: None,
        }
    }

    /// Registers an async tool handler with its [`ToolDescriptor`].
    #[must_use]
    pub fn tool(mut self, descriptor: ToolDescriptor, handler: ToolFn) -> Self {
        let name = descriptor.name.clone();
        self.tools.insert(
            name,
            RegisteredTool {
                descriptor,
                handler,
            },
        );
        self
    }

    /// Registers an async handler for incoming `http.invoke` requests.
    #[must_use]
    pub fn on_http(mut self, handler: HttpFn) -> Self {
        self.http_handler = Some(handler);
        self
    }

    /// Registers an async handler for incoming `channel.outbound` requests.
    #[must_use]
    pub fn on_channel_outbound(mut self, handler: ChannelOutboundFn) -> Self {
        self.channel_outbound_handler = Some(handler);
        self
    }

    /// Registers a custom async handler for incoming `plugin.health` probes.
    #[must_use]
    pub fn on_health(mut self, handler: HealthFn) -> Self {
        self.health_handler = Some(handler);
        self
    }

    /// Validates configuration and manifest (if present), returning a ready [`WireClient`].
    pub fn build(self) -> Result<WireClient, SdkError> {
        if self.config.endpoint.trim().is_empty() {
            return Err(SdkError::Protocol(
                "wire endpoint must not be empty".to_string(),
            ));
        }
        if self.config.plugin_id.trim().is_empty() {
            return Err(SdkError::Protocol(
                "plugin_id must not be empty".to_string(),
            ));
        }
        if let Some(ref manifest) = self.config.manifest {
            manifest.validate()?;
        }

        let default_timeout = self
            .config
            .manifest
            .as_ref()
            .and_then(|m| m.runtime.rpc_timeout_sec)
            .filter(|&secs| secs > 0)
            .map_or(Duration::from_secs(30), |secs| {
                Duration::from_secs(u64::from(secs))
            });

        Ok(WireClient {
            config: self.config,
            tools: Arc::new(self.tools),
            http_handler: self.http_handler,
            channel_outbound_handler: self.channel_outbound_handler,
            health_handler: self.health_handler,
            active_session: Arc::new(RwLock::new(None)),
            default_rpc_timeout: default_timeout,
        })
    }
}

/// Pure-Rust Wire v2 WebSocket sidecar client.
pub struct WireClient {
    config: WireClientConfig,
    tools: Arc<HashMap<String, RegisteredTool>>,
    http_handler: Option<HttpFn>,
    channel_outbound_handler: Option<ChannelOutboundFn>,
    health_handler: Option<HealthFn>,
    active_session: Arc<RwLock<Option<Arc<ActiveSession>>>>,
    default_rpc_timeout: Duration,
}

impl WireClient {
    /// Returns a [`WireClientBuilder`] for the given configuration.
    #[must_use]
    pub fn builder(config: WireClientConfig) -> WireClientBuilder {
        WireClientBuilder::new(config)
    }

    /// Returns a cloneable [`WireHandle`] bound to this client's active session.
    #[must_use]
    pub fn handle(&self) -> WireHandle {
        WireHandle {
            session: Arc::clone(&self.active_session),
            default_timeout: self.default_rpc_timeout,
        }
    }

    /// Connects once, completes the `plugin.register` handshake, and runs until
    /// `shutdown` is cancelled or the WebSocket session terminates.
    pub async fn connect_and_run(&self, shutdown: CancellationToken) -> Result<(), SdkError> {
        let (_established, res) = self.connect_and_run_session(shutdown).await;
        res
    }

    async fn connect_and_run_session(
        &self,
        shutdown: CancellationToken,
    ) -> (bool, Result<(), SdkError>) {
        if let Some(ref manifest) = self.config.manifest
            && let Err(err) = manifest.validate()
        {
            return (false, Err(err));
        }

        let max_bytes = self.config.effective_max_frame_bytes();
        let mut request = match self.config.endpoint.as_str().into_client_request() {
            Ok(req) => req,
            Err(err) => {
                return (
                    false,
                    Err(SdkError::Transport(format!("invalid wire endpoint: {err}"))),
                );
            }
        };

        let token_val = match HeaderValue::from_str(&self.config.token) {
            Ok(val) => val,
            Err(err) => {
                return (
                    false,
                    Err(SdkError::Auth(format!(
                        "invalid plugin token header: {err}"
                    ))),
                );
            }
        };
        request
            .headers_mut()
            .insert(HeaderName::from_static(PLUGIN_TOKEN_HEADER), token_val);

        let ws_config = WebSocketConfig::default()
            .max_frame_size(Some(max_bytes))
            .max_message_size(Some(max_bytes));

        let (ws_stream, _response) =
            match connect_async_with_config(request, Some(ws_config), false).await {
                Ok(pair) => pair,
                Err(err) => return (false, Err(map_connect_error(err))),
            };

        let (mut ws_sink, mut ws_source) = ws_stream.split();

        // 1. Perform `plugin.register` handshake before installing active session.
        let mut descriptors: Vec<ToolDescriptor> =
            self.tools.values().map(|t| t.descriptor.clone()).collect();
        descriptors.sort_by(|a, b| a.name.cmp(&b.name));

        let reg_params = WireRegisterParams {
            plugin_id: self.config.plugin_id.clone(),
            version: self.config.version.clone(),
            tools: descriptors,
            capabilities: self.config.capabilities.clone(),
            manifest: self.config.manifest.clone(),
        };
        let reg_id = Value::String("register-1".to_string());
        let reg_payload = match serde_json::to_value(reg_params) {
            Ok(v) => v,
            Err(err) => {
                return (
                    false,
                    Err(SdkError::Protocol(format!(
                        "serialize plugin.register: {err}"
                    ))),
                );
            }
        };
        let reg_frame = WireFrame::request(reg_id.clone(), "plugin.register", reg_payload);
        let reg_text = match serialize_frame(&reg_frame, max_bytes) {
            Ok(t) => t,
            Err(err) => return (false, Err(err)),
        };
        if let Err(err) = ws_sink.send(Message::Text(reg_text.into())).await {
            return (
                false,
                Err(SdkError::Transport(format!("send plugin.register: {err}"))),
            );
        }

        let reg_key = WireIdKey::from_value(&reg_id);
        let handshake_fut = async {
            while let Some(msg_res) = ws_source.next().await {
                let msg = msg_res
                    .map_err(|err| SdkError::Transport(format!("handshake read error: {err}")))?;
                match msg {
                    Message::Text(text) => {
                        let frame: WireFrame =
                            serde_json::from_str(text.as_str()).map_err(|err| {
                                SdkError::Protocol(format!("malformed handshake frame: {err}"))
                            })?;
                        if frame.id.as_ref().and_then(WireIdKey::from_value) == reg_key {
                            if let Some(rpc_err) = frame.error {
                                return Err(SdkError::Rpc {
                                    code: rpc_err.code,
                                    message: rpc_err.message,
                                });
                            }
                            return Ok(());
                        }
                    }
                    Message::Ping(payload) => {
                        ws_sink.send(Message::Pong(payload)).await.map_err(|err| {
                            SdkError::Transport(format!("handshake pong error: {err}"))
                        })?;
                    }
                    Message::Close(frame) => {
                        return Err(SdkError::Transport(format!(
                            "host closed connection during handshake: {frame:?}"
                        )));
                    }
                    Message::Pong(_) | Message::Binary(_) | Message::Frame(_) => {}
                }
            }
            Err(SdkError::Transport(
                "host disconnected before plugin.register ack".to_string(),
            ))
        };

        match tokio::time::timeout(self.config.handshake_timeout, handshake_fut).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => return (false, Err(err)),
            Err(_) => {
                return (
                    false,
                    Err(SdkError::Timeout(format!(
                        "plugin.register handshake timed out after {}ms",
                        self.config.handshake_timeout.as_millis()
                    ))),
                );
            }
        }

        // 2. Handshake succeeded — spawn writer & heartbeat tasks and install active session.
        let session_shutdown = shutdown.child_token();
        let (outbound_tx, mut outbound_rx) = mpsc::channel::<WireFrame>(256);
        let pending_host_calls: PendingHostCalls = Arc::new(Mutex::new(HashMap::new()));
        let in_flight: InFlightTasks = Arc::new(Mutex::new(HashMap::new()));

        let session = Arc::new(ActiveSession {
            outbound_tx: outbound_tx.clone(),
            pending_host_calls: Arc::clone(&pending_host_calls),
            next_id: AtomicU64::new(1),
        });
        {
            let mut guard = self.active_session.write().await;
            *guard = Some(Arc::clone(&session));
        }

        let writer_shutdown = session_shutdown.clone();
        let writer_pending = Arc::clone(&pending_host_calls);
        let writer_task = tokio::spawn(async move {
            while let Some(frame) = outbound_rx.recv().await {
                match serialize_frame(&frame, max_bytes) {
                    Ok(encoded) => {
                        if let Err(err) = ws_sink.send(Message::Text(encoded.into())).await {
                            tracing::warn!(error = %err, "wire writer failed sending frame");
                            break;
                        }
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "wire writer rejected oversized/invalid frame");
                        if frame.method.is_some() {
                            if let Some(key) = frame.id.as_ref().and_then(WireIdKey::from_value) {
                                let sender = {
                                    let mut guard = writer_pending.lock().await;
                                    guard.remove(&key)
                                };
                                if let Some(tx) = sender {
                                    let _ = tx.send(Err(err));
                                }
                            }
                        } else if frame.id.is_some() {
                            let err_frame = WireFrame::err_result(
                                frame.id,
                                rpc_code::INVALID_REQUEST,
                                err.to_string(),
                            );
                            if let Ok(encoded_err) = serialize_frame(&err_frame, max_bytes)
                                && let Err(send_err) =
                                    ws_sink.send(Message::Text(encoded_err.into())).await
                            {
                                tracing::warn!(
                                    error = %send_err,
                                    "wire writer failed sending frame-too-large error response"
                                );
                                break;
                            }
                        }
                    }
                }
            }
            let _ = ws_sink.send(Message::Close(None)).await;
            writer_shutdown.cancel();
        });

        let heartbeat_session = Arc::clone(&session);
        let heartbeat_interval = self.config.heartbeat_interval;
        let heartbeat_shutdown = session_shutdown.clone();
        let heartbeat_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(heartbeat_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Skip immediate t=0 tick so we send after one full interval.
            ticker.tick().await;
            loop {
                tokio::select! {
                    () = heartbeat_shutdown.cancelled() => break,
                    _ = ticker.tick() => {
                        let (id_val, _key) = heartbeat_session.next_request_id();
                        let hb_frame = WireFrame::request(id_val, "plugin.health", json!({}));
                        if heartbeat_session.outbound_tx.send(hb_frame).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        // 3. Main inbound read loop.
        let mut loop_result: Result<(), SdkError> = Ok(());
        loop {
            tokio::select! {
                () = session_shutdown.cancelled() => {
                    break;
                }
                maybe_msg = ws_source.next() => {
                    match maybe_msg {
                        Some(Ok(Message::Text(text))) => {
                            if let Err(err) = self
                                .handle_inbound_text_frame(
                                    text.as_str(),
                                    max_bytes,
                                    &outbound_tx,
                                    &pending_host_calls,
                                    &in_flight,
                                    &session_shutdown,
                                )
                                .await
                            {
                                loop_result = Err(err);
                                break;
                            }
                        }
                        Some(Ok(Message::Close(_))) => {
                            if !shutdown.is_cancelled() {
                                loop_result = Err(SdkError::Transport(
                                    "host closed wire WebSocket connection".to_string(),
                                ));
                            }
                            break;
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Binary(_) | Message::Frame(_))) => {}
                        Some(Err(err)) => {
                            if matches!(err, tokio_tungstenite::tungstenite::Error::Capacity(_)) {
                                let msg = format!(
                                    "inbound wire frame exceeded max {max_bytes} bytes: {err}"
                                );
                                let _ = outbound_tx
                                    .send(WireFrame::err_result(
                                        None,
                                        rpc_code::INVALID_REQUEST,
                                        msg.clone(),
                                    ))
                                    .await;
                                loop_result = Err(SdkError::Protocol(msg));
                            } else {
                                loop_result = Err(SdkError::Transport(format!("wire read error: {err}")));
                            }
                            break;
                        }
                        None => {
                            if !shutdown.is_cancelled() {
                                loop_result = Err(SdkError::Transport(
                                    "wire WebSocket stream ended unexpectedly".to_string(),
                                ));
                            }
                            break;
                        }
                    }
                }
            }
        }

        // 4. Clean teardown: clear active session, cancel in-flight tasks, fail pending host RPCs.
        {
            let mut guard = self.active_session.write().await;
            *guard = None;
        }
        session_shutdown.cancel();
        {
            let mut tasks = in_flight.lock().await;
            for (_, token) in tasks.drain() {
                token.cancel();
            }
        }
        {
            let mut pending = pending_host_calls.lock().await;
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err(SdkError::Transport("wire session closed".to_string())));
            }
        }

        drop(outbound_tx);
        drop(session);
        let _ = heartbeat_task.await;
        let _ = writer_task.await;

        (true, loop_result)
    }

    async fn handle_inbound_text_frame(
        &self,
        text: &str,
        max_bytes: usize,
        outbound_tx: &mpsc::Sender<WireFrame>,
        pending_host_calls: &PendingHostCalls,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) -> Result<(), SdkError> {
        if text.len() > max_bytes {
            let msg = format!(
                "inbound wire frame size {} exceeds max {max_bytes} bytes",
                text.len()
            );
            tracing::error!(
                bytes = text.len(),
                max_bytes,
                "rejecting oversized inbound frame"
            );
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    None,
                    rpc_code::INVALID_REQUEST,
                    msg.clone(),
                ))
                .await;
            return Err(SdkError::Protocol(msg));
        }

        match serde_json::from_str::<WireFrame>(text) {
            Ok(frame) => {
                self.dispatch_frame(
                    frame,
                    outbound_tx,
                    pending_host_calls,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        None,
                        rpc_code::PARSE_ERROR,
                        format!("invalid JSON-RPC frame: {err}"),
                    ))
                    .await;
            }
        }
        Ok(())
    }

    /// Runs [`WireClient::connect_and_run`] in an exponential-backoff reconnect loop with jitter
    /// until `shutdown` is cancelled, resetting the backoff delay after each established session.
    pub async fn run_with_reconnect(&self, shutdown: CancellationToken) -> Result<(), SdkError> {
        if let Some(ref manifest) = self.config.manifest {
            manifest.validate()?;
        }

        let initial_delay = self.config.reconnect_initial_delay;
        let mut delay = initial_delay;
        let max_delay = self.config.reconnect_max_delay.max(initial_delay);

        loop {
            if shutdown.is_cancelled() {
                return Ok(());
            }

            let (established, res) = self.connect_and_run_session(shutdown.clone()).await;
            match res {
                Ok(()) => return Ok(()),
                Err(SdkError::Auth(msg)) => return Err(SdkError::Auth(msg)),
                Err(SdkError::InvalidManifest(msg)) => return Err(SdkError::InvalidManifest(msg)),
                Err(err) => {
                    if shutdown.is_cancelled() {
                        return Ok(());
                    }
                    if established {
                        delay = initial_delay;
                    }
                    let jittered = apply_jitter(delay);
                    tracing::warn!(
                        error = %err,
                        established,
                        retry_in_ms = jittered.as_millis(),
                        "wire session disconnected; scheduling reconnect"
                    );
                    tokio::select! {
                        () = shutdown.cancelled() => return Ok(()),
                        () = tokio::time::sleep(jittered) => {}
                    }
                    delay = next_reconnect_delay(delay, initial_delay, max_delay, false);
                }
            }
        }
    }

    async fn dispatch_frame(
        &self,
        frame: WireFrame,
        outbound_tx: &mpsc::Sender<WireFrame>,
        pending_host_calls: &PendingHostCalls,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        if frame.jsonrpc != WIRE_JSONRPC_VERSION {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    frame.id,
                    rpc_code::INVALID_REQUEST,
                    format!("unsupported jsonrpc version '{}'", frame.jsonrpc),
                ))
                .await;
            return;
        }

        let Some(method) = frame.method else {
            // Response frame for a pending plugin -> host RPC.
            if let Some(key) = frame.id.as_ref().and_then(WireIdKey::from_value) {
                let sender = {
                    let mut guard = pending_host_calls.lock().await;
                    guard.remove(&key)
                };
                if let Some(tx) = sender {
                    let outcome = if let Some(rpc_err) = frame.error {
                        Err(SdkError::Rpc {
                            code: rpc_err.code,
                            message: rpc_err.message,
                        })
                    } else {
                        Ok(frame.result.unwrap_or(Value::Null))
                    };
                    let _ = tx.send(outcome);
                }
            }
            return;
        };

        match method.as_str() {
            "rpc.cancel" => {
                self.handle_rpc_cancel(frame.id, frame.params, outbound_tx, in_flight)
                    .await;
            }
            "plugin.health" => {
                self.handle_plugin_health(frame.id, outbound_tx, in_flight, session_shutdown)
                    .await;
            }
            "tool.invoke" => {
                self.handle_tool_invoke(
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            "http.invoke" => {
                self.handle_http_invoke(
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            "channel.outbound" => {
                self.handle_channel_outbound(
                    frame.id,
                    frame.params,
                    outbound_tx,
                    in_flight,
                    session_shutdown,
                )
                .await;
            }
            other => {
                if frame.id.is_some() {
                    let _ = outbound_tx
                        .send(WireFrame::err_result(
                            frame.id,
                            rpc_code::METHOD_NOT_FOUND,
                            format!("method '{other}' not found"),
                        ))
                        .await;
                }
            }
        }
    }

    async fn handle_rpc_cancel(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &Arc<Mutex<HashMap<WireIdKey, CancellationToken>>>,
    ) {
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing rpc.cancel params",
                ))
                .await;
            return;
        };
        let parsed: WireRpcCancelParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid rpc.cancel params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let cancelled = if let Some(target_key) = WireIdKey::from_value(&parsed.id) {
            let token = {
                let mut guard = in_flight.lock().await;
                guard.remove(&target_key)
            };
            if let Some(tok) = token {
                tok.cancel();
                true
            } else {
                false
            }
        } else {
            false
        };

        if id.is_some() {
            let _ = outbound_tx
                .send(WireFrame::ok_result(id, json!({ "cancelled": cancelled })))
                .await;
        }
    }

    async fn handle_plugin_health(
        &self,
        id: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &InFlightTasks,
        session_shutdown: &CancellationToken,
    ) {
        let Some(ref handler) = self.health_handler else {
            let _ = outbound_tx
                .send(WireFrame::ok_result(
                    id,
                    json!({
                        "ok": true,
                        "plugin_id": self.config.plugin_id,
                        "version": self.config.version,
                    }),
                ))
                .await;
            return;
        };

        let handler = Arc::clone(handler);
        let req_token = session_shutdown.child_token();
        let id_key = id.as_ref().and_then(WireIdKey::from_value);
        if let Some(ref key) = id_key {
            let mut guard = in_flight.lock().await;
            guard.insert(key.clone(), req_token.clone());
        }

        let out_tx = outbound_tx.clone();
        let in_flight_ref = Arc::clone(in_flight);
        // Spawn off the read loop so slow custom health probes never block inbound frames.
        tokio::spawn(async move {
            let resp = tokio::select! {
                () = req_token.cancelled() => {
                    WireFrame::err_result(id, rpc_code::CANCELLED, "health probe cancelled")
                }
                outcome = handler() => match outcome {
                    Ok(val) => WireFrame::ok_result(id, val),
                    Err(err) => WireFrame::err_result(id, rpc_code::INTERNAL_ERROR, err.to_string()),
                }
            };
            if let Some(ref key) = id_key {
                let mut guard = in_flight_ref.lock().await;
                guard.remove(key);
            }
            let _ = out_tx.send(resp).await;
        });
    }

    async fn handle_tool_invoke(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &Arc<Mutex<HashMap<WireIdKey, CancellationToken>>>,
        session_shutdown: &CancellationToken,
    ) {
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing tool.invoke params",
                ))
                .await;
            return;
        };
        let invoke: WireToolInvokeParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid tool.invoke params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let Some(registered) = self.tools.get(&invoke.tool_name) else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::METHOD_NOT_FOUND,
                    format!("tool '{}' not registered", invoke.tool_name),
                ))
                .await;
            return;
        };

        let handler = Arc::clone(&registered.handler);
        let req_token = session_shutdown.child_token();
        let id_key = id.as_ref().and_then(WireIdKey::from_value);
        if let Some(ref key) = id_key {
            let mut guard = in_flight.lock().await;
            guard.insert(key.clone(), req_token.clone());
        }

        let out_tx = outbound_tx.clone();
        let in_flight_ref = Arc::clone(in_flight);
        tokio::spawn(async move {
            let outcome = handler(invoke, req_token.clone()).await;
            if let Some(ref key) = id_key {
                let mut guard = in_flight_ref.lock().await;
                guard.remove(key);
            }
            let frame = match outcome {
                Ok(res) => match serde_json::to_value(res) {
                    Ok(val) => WireFrame::ok_result(id, val),
                    Err(err) => WireFrame::err_result(
                        id,
                        rpc_code::INTERNAL_ERROR,
                        format!("serialize tool result: {err}"),
                    ),
                },
                Err(SdkError::Cancelled) => {
                    WireFrame::err_result(id, rpc_code::CANCELLED, "request cancelled")
                }
                Err(SdkError::Rpc { code, message }) => WireFrame::err_result(id, code, message),
                Err(err) => WireFrame::err_result(id, rpc_code::INTERNAL_ERROR, err.to_string()),
            };
            let _ = out_tx.send(frame).await;
        });
    }

    async fn handle_http_invoke(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &Arc<Mutex<HashMap<WireIdKey, CancellationToken>>>,
        session_shutdown: &CancellationToken,
    ) {
        let Some(ref handler) = self.http_handler else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::METHOD_NOT_FOUND,
                    "http.invoke handler not registered",
                ))
                .await;
            return;
        };
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing http.invoke params",
                ))
                .await;
            return;
        };
        let invoke: WireHttpInvokeParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid http.invoke params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let handler = Arc::clone(handler);
        let req_token = session_shutdown.child_token();
        let id_key = id.as_ref().and_then(WireIdKey::from_value);
        if let Some(ref key) = id_key {
            let mut guard = in_flight.lock().await;
            guard.insert(key.clone(), req_token.clone());
        }

        let out_tx = outbound_tx.clone();
        let in_flight_ref = Arc::clone(in_flight);
        tokio::spawn(async move {
            let outcome = handler(invoke, req_token).await;
            if let Some(ref key) = id_key {
                let mut guard = in_flight_ref.lock().await;
                guard.remove(key);
            }
            let frame = match outcome {
                Ok(res) => match serde_json::to_value(res) {
                    Ok(val) => WireFrame::ok_result(id, val),
                    Err(err) => WireFrame::err_result(
                        id,
                        rpc_code::INTERNAL_ERROR,
                        format!("serialize http result: {err}"),
                    ),
                },
                Err(SdkError::Cancelled) => {
                    WireFrame::err_result(id, rpc_code::CANCELLED, "request cancelled")
                }
                Err(SdkError::Rpc { code, message }) => WireFrame::err_result(id, code, message),
                Err(err) => WireFrame::err_result(id, rpc_code::INTERNAL_ERROR, err.to_string()),
            };
            let _ = out_tx.send(frame).await;
        });
    }

    async fn handle_channel_outbound(
        &self,
        id: Option<Value>,
        params: Option<Value>,
        outbound_tx: &mpsc::Sender<WireFrame>,
        in_flight: &Arc<Mutex<HashMap<WireIdKey, CancellationToken>>>,
        session_shutdown: &CancellationToken,
    ) {
        let Some(ref handler) = self.channel_outbound_handler else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::METHOD_NOT_FOUND,
                    "channel.outbound handler not registered",
                ))
                .await;
            return;
        };
        let Some(raw) = params else {
            let _ = outbound_tx
                .send(WireFrame::err_result(
                    id,
                    rpc_code::INVALID_PARAMS,
                    "missing channel.outbound params",
                ))
                .await;
            return;
        };
        let invoke: WireChannelOutboundParams = match serde_json::from_value(raw) {
            Ok(p) => p,
            Err(err) => {
                let _ = outbound_tx
                    .send(WireFrame::err_result(
                        id,
                        rpc_code::INVALID_PARAMS,
                        format!("invalid channel.outbound params: {err}"),
                    ))
                    .await;
                return;
            }
        };

        let handler = Arc::clone(handler);
        let req_token = session_shutdown.child_token();
        let id_key = id.as_ref().and_then(WireIdKey::from_value);
        if let Some(ref key) = id_key {
            let mut guard = in_flight.lock().await;
            guard.insert(key.clone(), req_token.clone());
        }

        let out_tx = outbound_tx.clone();
        let in_flight_ref = Arc::clone(in_flight);
        tokio::spawn(async move {
            let outcome = handler(invoke, req_token).await;
            if let Some(ref key) = id_key {
                let mut guard = in_flight_ref.lock().await;
                guard.remove(key);
            }
            let frame = match outcome {
                Ok(res) => match serde_json::to_value(res) {
                    Ok(val) => WireFrame::ok_result(id, val),
                    Err(err) => WireFrame::err_result(
                        id,
                        rpc_code::INTERNAL_ERROR,
                        format!("serialize channel.outbound ack: {err}"),
                    ),
                },
                Err(SdkError::Cancelled) => {
                    WireFrame::err_result(id, rpc_code::CANCELLED, "request cancelled")
                }
                Err(SdkError::Rpc { code, message }) => WireFrame::err_result(id, code, message),
                Err(err) => WireFrame::err_result(id, rpc_code::INTERNAL_ERROR, err.to_string()),
            };
            let _ = out_tx.send(frame).await;
        });
    }
}

fn serialize_frame(frame: &WireFrame, max_bytes: usize) -> Result<String, SdkError> {
    let encoded = serde_json::to_string(frame)
        .map_err(|err| SdkError::Protocol(format!("serialize wire frame: {err}")))?;
    if encoded.len() > max_bytes {
        return Err(SdkError::Protocol(format!(
            "wire frame size {} exceeds max {max_bytes} bytes",
            encoded.len()
        )));
    }
    Ok(encoded)
}

fn map_connect_error(err: tokio_tungstenite::tungstenite::Error) -> SdkError {
    if let tokio_tungstenite::tungstenite::Error::Http(ref resp) = err {
        let code = resp.status().as_u16();
        if code == 401 || code == 403 {
            return SdkError::Auth(format!("host rejected plugin token with HTTP {code}"));
        }
    }
    SdkError::Transport(format!("wire websocket connect failed: {err}"))
}

fn next_reconnect_delay(
    current: Duration,
    initial: Duration,
    max: Duration,
    established: bool,
) -> Duration {
    if established {
        initial
    } else {
        current.saturating_mul(2).min(max.max(initial))
    }
}

fn apply_jitter(base: Duration) -> Duration {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u64, |d| u64::from(d.subsec_nanos()));
    // Add 0..=25% jitter without external RNG dependencies.
    let base_ms = u64::try_from(base.as_millis()).unwrap_or(u64::MAX);
    let quarter = (base_ms / 4).max(1);
    let jitter_ms = nanos % quarter;
    Duration::from_millis(base_ms.saturating_add(jitter_ms))
}

#[cfg(test)]
mod tests {
    use tokio::sync::Notify;

    use super::*;

    fn test_client() -> Result<WireClient, SdkError> {
        let cfg = WireClientConfig::new(
            "ws://127.0.0.1:9999/api/v1/ext/wire/ws",
            "test-token",
            "sdk-unit-test",
            "1.0.0",
        );
        WireClient::builder(cfg).build()
    }

    #[tokio::test]
    async fn oversized_inbound_frame_returns_explicit_protocol_error_and_notifies_peer()
    -> Result<(), Box<dyn std::error::Error>> {
        let client = test_client()?;
        let (tx, mut rx) = mpsc::channel(8);
        let pending: PendingHostCalls = Arc::new(Mutex::new(HashMap::new()));
        let in_flight: InFlightTasks = Arc::new(Mutex::new(HashMap::new()));
        let shutdown = CancellationToken::new();

        let oversized = "x".repeat(2049);
        let err = client
            .handle_inbound_text_frame(&oversized, 2048, &tx, &pending, &in_flight, &shutdown)
            .await
            .err()
            .ok_or("expected oversized inbound frame to return Err")?;
        assert!(matches!(err, SdkError::Protocol(_)));
        assert!(err.to_string().contains("exceeds max 2048"));

        let reply = rx.try_recv()?;
        let rpc_err = reply.error.ok_or("expected JSON-RPC error frame")?;
        assert_eq!(rpc_err.code, rpc_code::INVALID_REQUEST);
        assert!(rpc_err.message.contains("exceeds max 2048"));
        Ok(())
    }

    #[test]
    fn reconnect_backoff_doubles_on_failure_and_resets_after_established_session() {
        let initial = Duration::from_secs(1);
        let max = Duration::from_secs(30);

        let d1 = next_reconnect_delay(initial, initial, max, false);
        assert_eq!(d1, Duration::from_secs(2));
        let d2 = next_reconnect_delay(d1, initial, max, false);
        assert_eq!(d2, Duration::from_secs(4));
        let d_cap = next_reconnect_delay(Duration::from_secs(20), initial, max, false);
        assert_eq!(d_cap, Duration::from_secs(30));

        // After a healthy established session, backoff resets back to initial delay.
        let d_reset = next_reconnect_delay(d_cap, initial, max, true);
        assert_eq!(d_reset, initial);
    }

    #[tokio::test]
    async fn slow_health_handler_does_not_block_dispatch_read_loop()
    -> Result<(), Box<dyn std::error::Error>> {
        let gate = Arc::new(Notify::new());
        let gate_for_health = Arc::clone(&gate);
        let health_started = Arc::new(Notify::new());
        let health_started_clone = Arc::clone(&health_started);

        let cfg = WireClientConfig::new(
            "ws://127.0.0.1:9999/api/v1/ext/wire/ws",
            "test-token",
            "sdk-health-test",
            "1.0.0",
        );
        let echo_desc = ToolDescriptor {
            name: "fast_echo".to_string(),
            module_id: "sdk-health-test".to_string(),
            description: "Fast echo".to_string(),
            risk_level: crate::ToolRiskLevel::ReadOnly,
            parameters_schema: json!({"type": "object"}),
        };
        let client = WireClient::builder(cfg)
            .on_health(Arc::new(move || {
                let g = Arc::clone(&gate_for_health);
                let started = Arc::clone(&health_started_clone);
                Box::pin(async move {
                    started.notify_one();
                    g.notified().await;
                    Ok(json!({ "ok": true, "probe": "slow" }))
                })
            }))
            .tool(
                echo_desc,
                Arc::new(|params, _cancel| {
                    Box::pin(async move {
                        Ok(WireToolResultParams {
                            tool_name: Some(params.tool_name),
                            ok: true,
                            summary: "fast".to_string(),
                            result_json: json!({ "fast": true }),
                        })
                    })
                }),
            )
            .build()?;

        let (tx, mut rx) = mpsc::channel(8);
        let pending: PendingHostCalls = Arc::new(Mutex::new(HashMap::new()));
        let in_flight: InFlightTasks = Arc::new(Mutex::new(HashMap::new()));
        let shutdown = CancellationToken::new();

        // Dispatch slow plugin.health — must return immediately without awaiting handler.
        let health_frame = WireFrame::request("h-1", "plugin.health", json!({}));
        tokio::time::timeout(
            Duration::from_millis(100),
            client.dispatch_frame(health_frame, &tx, &pending, &in_flight, &shutdown),
        )
        .await?;
        tokio::time::timeout(Duration::from_secs(1), health_started.notified()).await?;

        // While plugin.health is still blocked, dispatch fast_echo and confirm it replies first.
        let tool_frame = WireFrame::request(
            "t-1",
            "tool.invoke",
            json!({ "tool_name": "fast_echo", "space_id": "sp-1", "arguments": {} }),
        );
        client
            .dispatch_frame(tool_frame, &tx, &pending, &in_flight, &shutdown)
            .await;

        let first_reply = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await?
            .ok_or("expected tool reply")?;
        assert_eq!(first_reply.id, Some(json!("t-1")));
        assert_eq!(
            first_reply.result.as_ref().map(|r| &r["ok"]),
            Some(&json!(true))
        );

        // Unblock health handler and confirm its response arrives cleanly.
        gate.notify_one();
        let second_reply = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await?
            .ok_or("expected health reply")?;
        assert_eq!(second_reply.id, Some(json!("h-1")));
        assert_eq!(
            second_reply.result.as_ref().map(|r| &r["probe"]),
            Some(&json!("slow"))
        );
        Ok(())
    }
}
