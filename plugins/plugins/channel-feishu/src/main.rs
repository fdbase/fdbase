//! FDBase Feishu interactive channel and HITL approval card Wire v2 sidecar.

mod crypto;
mod handler;

use std::env;
use std::sync::Arc;

use fdbase_plugin_sdk::{
    BoxFuture, ManifestV2, SdkError, WIRE_JSONRPC_VERSION, WireChannelAck,
    WireChannelCardActionParams, WireChannelInboundParams, WireChannelOutboundParams, WireClient,
    WireClientConfig, WireFrame, WireHttpInvokeParams, WireToolInvokeParams, rpc_code,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use crate::crypto::DEFAULT_TIMESTAMP_SKEW_SECS;
use crate::handler::{
    DEFAULT_FEISHU_API_BASE, FeishuConfig, FeishuHandler, HostDispatcher, LazyWireDispatcher,
    TOOL_FEISHU_SEND_CARD, feishu_send_card_descriptor,
};

const EMBEDDED_MANIFEST_JSON: &str = include_str!("../fdbase-extension.json");

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let health_check_mode = args.iter().any(|a| a == "--health-check");
    let stdio_mode = args.iter().any(|a| a == "--stdio")
        || env::var("FDBASE_TRANSPORT")
            .ok()
            .is_some_and(|v| v.eq_ignore_ascii_case("stdio"));

    // Keep stdout clean for `--health-check` and `--stdio` JSON-RPC framing.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let manifest = load_and_validate_manifest()?;
    let feishu_cfg = load_feishu_config(&manifest);

    if health_check_mode {
        let output = json!({
            "ok": true,
            "plugin_id": feishu_cfg.plugin_id,
            "version": feishu_cfg.version,
            "schema_version": manifest.schema_version,
            "transport": manifest.runtime.transport,
            "public_routes": manifest.public_routes,
            "capabilities": manifest.capabilities,
        });
        println!("{output}");
        return Ok(());
    }

    if stdio_mode {
        return run_stdio_loop(feishu_cfg).await;
    }

    run_reverse_ws(manifest, feishu_cfg).await
}

fn load_and_validate_manifest() -> Result<ManifestV2, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(EMBEDDED_MANIFEST_JSON)
        .map_err(|err| SdkError::InvalidManifest(format!("parse embedded manifest: {err}")))?;
    manifest.validate()?;
    Ok(manifest)
}

fn load_feishu_config(manifest: &ManifestV2) -> FeishuConfig {
    let plugin_id = env::var("FDBASE_PLUGIN_ID")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| manifest.id.clone());
    let version = env::var("FDBASE_PLUGIN_VERSION")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| manifest.version.clone());
    let api_base = env::var("FEISHU_API_BASE")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_FEISHU_API_BASE.to_string());
    let max_timestamp_skew_secs = env::var("FEISHU_TIMESTAMP_SKEW_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|&secs| secs > 0)
        .unwrap_or(DEFAULT_TIMESTAMP_SKEW_SECS);
    let dry_run = env::var("FEISHU_DRY_RUN")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));

    FeishuConfig {
        plugin_id,
        version,
        app_id: env::var("FEISHU_APP_ID").unwrap_or_default(),
        app_secret: env::var("FEISHU_APP_SECRET").unwrap_or_default(),
        encrypt_key: env::var("FEISHU_ENCRYPT_KEY").unwrap_or_default(),
        verification_token: env::var("FEISHU_VERIFICATION_TOKEN").unwrap_or_default(),
        api_base,
        bot_open_id: non_empty_env("FEISHU_BOT_OPEN_ID"),
        default_receive_id: non_empty_env("FEISHU_DEFAULT_RECEIVE_ID"),
        pwa_base_url: non_empty_env("FEISHU_PWA_BASE_URL"),
        max_timestamp_skew_secs,
        dry_run,
    }
}

fn non_empty_env(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

async fn run_reverse_ws(
    manifest: ManifestV2,
    feishu_cfg: FeishuConfig,
) -> Result<(), Box<dyn std::error::Error>> {
    let endpoint = env::var("FDBASE_WIRE_URL").map_err(|_| {
        SdkError::Protocol("FDBASE_WIRE_URL environment variable is required".into())
    })?;
    let token = env::var("FDBASE_PLUGIN_TOKEN").map_err(|_| {
        SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".into())
    })?;

    let plugin_id = feishu_cfg.plugin_id.clone();
    let version = feishu_cfg.version.clone();
    let capabilities = manifest.capabilities.clone();

    let lazy_dispatcher = Arc::new(LazyWireDispatcher::new());
    let handler = Arc::new(FeishuHandler::new(
        feishu_cfg,
        Arc::clone(&lazy_dispatcher) as Arc<dyn HostDispatcher>,
    )?);

    let mut wire_cfg = WireClientConfig::new(endpoint, token, plugin_id.clone(), version);
    wire_cfg.manifest = Some(manifest);
    wire_cfg.capabilities = capabilities;

    let http_handler = Arc::clone(&handler);
    let outbound_handler = Arc::clone(&handler);
    let tool_handler = Arc::clone(&handler);
    let health_handler = Arc::clone(&handler);

    let client = WireClient::builder(wire_cfg)
        .tool(
            feishu_send_card_descriptor(&plugin_id),
            Arc::new(move |params, _cancel| {
                let h = Arc::clone(&tool_handler);
                Box::pin(async move { h.handle_send_card_tool(params).await })
            }),
        )
        .on_http(Arc::new(move |req, _cancel| {
            let h = Arc::clone(&http_handler);
            Box::pin(async move { Ok(h.handle_http(req).await) })
        }))
        .on_channel_outbound(Arc::new(move |msg, _cancel| {
            let h = Arc::clone(&outbound_handler);
            Box::pin(async move { h.handle_channel_outbound(msg).await })
        }))
        .on_health(Arc::new(move || {
            let h = Arc::clone(&health_handler);
            Box::pin(async move { Ok(h.health_payload().await) })
        }))
        .build()?;

    lazy_dispatcher.bind(client.handle());

    let shutdown = CancellationToken::new();
    let signal_token = shutdown.clone();
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        tracing::info!("shutdown signal received; closing channel-feishu sidecar");
        signal_token.cancel();
    });

    client.run_with_reconnect(shutdown).await?;
    Ok(())
}

/// Dispatcher that emits Wire v2 JSON-RPC notifications over stdout in `--stdio` mode.
struct StdioDispatcher {
    stdout: Arc<Mutex<tokio::io::Stdout>>,
}

impl StdioDispatcher {
    async fn write_frame(&self, frame: &WireFrame) -> Result<(), SdkError> {
        let mut encoded = serde_json::to_string(frame)
            .map_err(|err| SdkError::Protocol(format!("serialize stdio frame: {err}")))?;
        encoded.push('\n');
        let mut out = self.stdout.lock().await;
        out.write_all(encoded.as_bytes()).await?;
        out.flush().await?;
        Ok(())
    }
}

impl HostDispatcher for StdioDispatcher {
    fn send_channel_inbound(
        &self,
        params: WireChannelInboundParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
        let stdout = Arc::clone(&self.stdout);
        Box::pin(async move {
            let payload = serde_json::to_value(params)
                .map_err(|err| SdkError::Protocol(format!("serialize channel.inbound: {err}")))?;
            let frame = WireFrame::notification("channel.inbound", payload);
            let dispatcher = StdioDispatcher { stdout };
            dispatcher.write_frame(&frame).await?;
            Ok(WireChannelAck {
                ok: true,
                message_id: None,
                error: None,
            })
        })
    }

    fn send_channel_card_action(
        &self,
        params: WireChannelCardActionParams,
    ) -> BoxFuture<Result<WireChannelAck, SdkError>> {
        let stdout = Arc::clone(&self.stdout);
        Box::pin(async move {
            let payload = serde_json::to_value(params).map_err(|err| {
                SdkError::Protocol(format!("serialize channel.card_action: {err}"))
            })?;
            let frame = WireFrame::notification("channel.card_action", payload);
            let dispatcher = StdioDispatcher { stdout };
            dispatcher.write_frame(&frame).await?;
            Ok(WireChannelAck {
                ok: true,
                message_id: None,
                error: None,
            })
        })
    }
}

async fn run_stdio_loop(feishu_cfg: FeishuConfig) -> Result<(), Box<dyn std::error::Error>> {
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let dispatcher = Arc::new(StdioDispatcher {
        stdout: Arc::clone(&stdout),
    });
    let handler = FeishuHandler::new(
        feishu_cfg,
        Arc::clone(&dispatcher) as Arc<dyn HostDispatcher>,
    )?;

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<WireFrame>(trimmed) {
            Ok(frame) => dispatch_stdio_frame(&handler, frame).await,
            Err(err) => Some(WireFrame::err_result(
                None,
                rpc_code::PARSE_ERROR,
                format!("invalid JSON-RPC frame: {err}"),
            )),
        };
        if let Some(resp_frame) = response {
            dispatcher.write_frame(&resp_frame).await?;
        }
    }
    Ok(())
}

async fn dispatch_stdio_frame(handler: &FeishuHandler, frame: WireFrame) -> Option<WireFrame> {
    if frame.jsonrpc != WIRE_JSONRPC_VERSION {
        return Some(WireFrame::err_result(
            frame.id,
            rpc_code::INVALID_REQUEST,
            format!("unsupported jsonrpc version '{}'", frame.jsonrpc),
        ));
    }
    let method = frame.method?;
    let id = frame.id;
    let params = frame.params.unwrap_or(Value::Null);

    match method.as_str() {
        "plugin.health" => Some(WireFrame::ok_result(id, handler.health_payload().await)),
        "http.invoke" => match serde_json::from_value::<WireHttpInvokeParams>(params) {
            Ok(req) => {
                let res = handler.handle_http(req).await;
                match serde_json::to_value(res) {
                    Ok(val) => Some(WireFrame::ok_result(id, val)),
                    Err(err) => Some(WireFrame::err_result(
                        id,
                        rpc_code::INTERNAL_ERROR,
                        format!("serialize http result: {err}"),
                    )),
                }
            }
            Err(err) => Some(WireFrame::err_result(
                id,
                rpc_code::INVALID_PARAMS,
                format!("invalid http.invoke params: {err}"),
            )),
        },
        "channel.outbound" => match serde_json::from_value::<WireChannelOutboundParams>(params) {
            Ok(msg) => match handler.handle_channel_outbound(msg).await {
                Ok(ack) => match serde_json::to_value(ack) {
                    Ok(val) => Some(WireFrame::ok_result(id, val)),
                    Err(err) => Some(WireFrame::err_result(
                        id,
                        rpc_code::INTERNAL_ERROR,
                        format!("serialize outbound ack: {err}"),
                    )),
                },
                Err(err) => Some(WireFrame::err_result(
                    id,
                    rpc_code::INTERNAL_ERROR,
                    err.to_string(),
                )),
            },
            Err(err) => Some(WireFrame::err_result(
                id,
                rpc_code::INVALID_PARAMS,
                format!("invalid channel.outbound params: {err}"),
            )),
        },
        "tool.invoke" => match serde_json::from_value::<WireToolInvokeParams>(params) {
            Ok(call) if call.tool_name == TOOL_FEISHU_SEND_CARD => {
                match handler.handle_send_card_tool(call).await {
                    Ok(res) => match serde_json::to_value(res) {
                        Ok(val) => Some(WireFrame::ok_result(id, val)),
                        Err(err) => Some(WireFrame::err_result(
                            id,
                            rpc_code::INTERNAL_ERROR,
                            format!("serialize tool result: {err}"),
                        )),
                    },
                    Err(err) => Some(WireFrame::err_result(
                        id,
                        rpc_code::INTERNAL_ERROR,
                        err.to_string(),
                    )),
                }
            }
            Ok(call) => Some(WireFrame::err_result(
                id,
                rpc_code::METHOD_NOT_FOUND,
                format!("unknown tool '{}'", call.tool_name),
            )),
            Err(err) => Some(WireFrame::err_result(
                id,
                rpc_code::INVALID_PARAMS,
                format!("invalid tool.invoke params: {err}"),
            )),
        },
        other => Some(WireFrame::err_result(
            id,
            rpc_code::METHOD_NOT_FOUND,
            format!("method '{other}' not found"),
        )),
    }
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
