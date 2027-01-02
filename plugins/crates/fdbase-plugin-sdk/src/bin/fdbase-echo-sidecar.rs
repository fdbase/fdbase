//! Minimal reference Wire v2 sidecar binary (`fdbase-echo-sidecar`).

use std::collections::HashMap;
use std::env;
use std::sync::Arc;

use fdbase_plugin_sdk::{
    MANIFEST_SCHEMA_VERSION_V2, ManifestV2, PermissionsSpec, RuntimeSpec, RuntimeTier, SdkError,
    ToolDescriptor, ToolRiskLevel, TransportType, WireChannelAck, WireClient, WireClientConfig,
    WireHttpInvokeResult, WireToolResultParams,
};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let endpoint = env::var("FDBASE_WIRE_URL").map_err(|_| {
        SdkError::Protocol("FDBASE_WIRE_URL environment variable is required".into())
    })?;
    let token = env::var("FDBASE_PLUGIN_TOKEN").map_err(|_| {
        SdkError::Auth("FDBASE_PLUGIN_TOKEN environment variable is required".into())
    })?;
    let plugin_id = env::var("FDBASE_PLUGIN_ID").unwrap_or_else(|_| "echo-sidecar".to_string());
    let version = env::var("FDBASE_PLUGIN_VERSION").unwrap_or_else(|_| "0.1.0".to_string());

    let mut name = HashMap::new();
    name.insert(
        "en".to_string(),
        "FDBase Echo Reference Sidecar".to_string(),
    );
    let mut description = HashMap::new();
    description.insert(
        "en".to_string(),
        "Reference pure-Rust Wire v2 sidecar demonstrating tools, HTTP, and channel RPCs."
            .to_string(),
    );

    let manifest = ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: plugin_id.clone(),
        slug: plugin_id.replace('_', "-"),
        version: version.clone(),
        name,
        description: Some(description),
        license: "Apache-2.0".to_string(),
        grade: None,
        driver: None,
        capability_slots: Vec::new(),
        ui_slots: Vec::new(),
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: None,
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: None,
            healthcheck: None,
            rpc_timeout_sec: Some(30),
        },
        permissions: PermissionsSpec::default(),
        vault_secrets: Vec::new(),
        events: None,
        public_routes: vec!["/ping".to_string(), "/echo".to_string()],
        resources: None,
        capabilities: vec![
            "tools".to_string(),
            "http".to_string(),
            "channel.outbound".to_string(),
        ],
        tools: Vec::new(),
    };
    manifest.validate()?;

    let mut config = WireClientConfig::new(endpoint, token, plugin_id.clone(), version);
    config.manifest = Some(manifest);
    config.capabilities = vec![
        "tools".to_string(),
        "http".to_string(),
        "channel.outbound".to_string(),
    ];

    let echo_ping_desc = ToolDescriptor {
        name: "echo_ping".to_string(),
        module_id: plugin_id.clone(),
        description: "Read-only echo tool returning input arguments and space_id.".to_string(),
        risk_level: ToolRiskLevel::ReadOnly,
        parameters_schema: json!({
            "type": "object",
            "additionalProperties": true
        }),
    };

    let echo_write_desc = ToolDescriptor {
        name: "echo_write".to_string(),
        module_id: plugin_id,
        description: "Approval-gated write echo tool.".to_string(),
        risk_level: ToolRiskLevel::WriteRequiresApproval,
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "message": { "type": "string" }
            },
            "required": ["message"]
        }),
    };

    let client = WireClient::builder(config)
        .tool(
            echo_ping_desc,
            Arc::new(|params, _cancel| {
                Box::pin(async move {
                    Ok(WireToolResultParams {
                        tool_name: Some(params.tool_name),
                        ok: true,
                        summary: format!("echo_ping in space {}", params.space_id),
                        result_json: json!({
                            "space_id": params.space_id,
                            "arguments": params.arguments,
                        }),
                    })
                })
            }),
        )
        .tool(
            echo_write_desc,
            Arc::new(|params, _cancel| {
                Box::pin(async move {
                    Ok(WireToolResultParams {
                        tool_name: Some(params.tool_name),
                        ok: true,
                        summary: format!("echo_write committed in space {}", params.space_id),
                        result_json: json!({
                            "written": true,
                            "space_id": params.space_id,
                            "arguments": params.arguments,
                        }),
                    })
                })
            }),
        )
        .on_http(Arc::new(|req, _cancel| {
            Box::pin(async move {
                let mut headers = HashMap::new();
                headers.insert("content-type".to_string(), "application/json".to_string());

                match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/ping") => Ok(WireHttpInvokeResult {
                        status: 200,
                        headers,
                        body: json!({ "ok": true }).to_string(),
                    }),
                    ("POST", "/echo") => {
                        let parsed_body =
                            req.body.as_deref().map_or(serde_json::Value::Null, |raw| {
                                serde_json::from_str::<serde_json::Value>(raw)
                                    .unwrap_or_else(|_| serde_json::Value::String(raw.to_string()))
                            });
                        Ok(WireHttpInvokeResult {
                            status: 200,
                            headers,
                            body: json!({
                                "method": req.method,
                                "path": req.path,
                                "body": parsed_body,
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
            })
        }))
        .on_channel_outbound(Arc::new(|_msg, _cancel| {
            Box::pin(async move {
                Ok(WireChannelAck {
                    ok: true,
                    message_id: Some(format!("echo-{}", Uuid::new_v4())),
                    error: None,
                })
            })
        }))
        .build()?;

    let shutdown = CancellationToken::new();
    let signal_token = shutdown.clone();
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        tracing::info!("shutdown signal received; closing wire sidecar");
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
