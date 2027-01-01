//! Standard MCP JSON-RPC 2.0 stdio server for `ext-auth-browser`.

use std::sync::Arc;

use fdbase_plugin_sdk::ToolDescriptor;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

use crate::bridge::{BrowserBridge, MAX_EXTRACT_CHARS};
use crate::guard::DomainAllowlist;

/// Supported MCP protocol version advertised during `initialize`.
pub const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    jsonrpc: String,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i32,
    message: String,
}

impl JsonRpcResponse {
    fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    fn err(id: Value, code: i32, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ToolCallParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

#[derive(Debug, Deserialize)]
struct OpenUrlArgs {
    url: String,
    #[serde(default)]
    tab_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SnapshotArgs {
    #[serde(default)]
    tab_id: Option<String>,
    #[serde(default)]
    include_hidden: bool,
}

#[derive(Debug, Deserialize)]
struct ClickArgs {
    selector: String,
    #[serde(default)]
    tab_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FillInputArgs {
    selector: String,
    value: String,
    #[serde(default = "default_clear_first")]
    clear_first: bool,
    #[serde(default)]
    tab_id: Option<String>,
}

const fn default_clear_first() -> bool {
    true
}

#[derive(Debug, Deserialize)]
struct ExtractTextArgs {
    #[serde(default)]
    selector: Option<String>,
    #[serde(default = "default_max_chars")]
    max_chars: usize,
    #[serde(default)]
    tab_id: Option<String>,
}

const fn default_max_chars() -> usize {
    8192
}

/// MCP JSON-RPC 2.0 request dispatcher backed by a [`BrowserBridge`] and [`DomainAllowlist`].
pub struct McpBrowserServer {
    server_name: String,
    server_version: String,
    tools: Vec<ToolDescriptor>,
    allowlist: DomainAllowlist,
    bridge: Arc<dyn BrowserBridge>,
}

impl McpBrowserServer {
    /// Creates a new [`McpBrowserServer`].
    #[must_use]
    pub fn new(
        server_name: impl Into<String>,
        server_version: impl Into<String>,
        tools: Vec<ToolDescriptor>,
        allowlist: DomainAllowlist,
        bridge: Arc<dyn BrowserBridge>,
    ) -> Self {
        Self {
            server_name: server_name.into(),
            server_version: server_version.into(),
            tools,
            allowlist,
            bridge,
        }
    }

    /// Processes a single newline-delimited JSON-RPC 2.0 line.
    ///
    /// Returns `Ok(None)` for notifications that require no response.
    pub async fn handle_line(&self, line: &str) -> Option<String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }

        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = JsonRpcResponse::err(Value::Null, -32700, format!("parse error: {err}"));
                return serde_json::to_string(&resp).ok();
            }
        };

        let Some(id) = req.id else {
            // JSON-RPC notification (e.g. `notifications/initialized`).
            return None;
        };

        if req.jsonrpc != "2.0" {
            let resp = JsonRpcResponse::err(id, -32600, "unsupported jsonrpc version");
            return serde_json::to_string(&resp).ok();
        }

        let response = match req.method.as_str() {
            "initialize" => JsonRpcResponse::ok(
                id,
                json!({
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": self.server_name,
                        "version": self.server_version,
                    }
                }),
            ),
            "ping" => JsonRpcResponse::ok(id, json!({})),
            "tools/list" => {
                let mcp_tools: Vec<Value> = self
                    .tools
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "description": t.description,
                            "inputSchema": t.parameters_schema,
                            "annotations": {
                                "riskLevel": t.risk_level,
                            }
                        })
                    })
                    .collect();
                JsonRpcResponse::ok(id, json!({ "tools": mcp_tools }))
            }
            "tools/call" => self.handle_tool_call(id, req.params).await,
            other => JsonRpcResponse::err(id, -32601, format!("method '{other}' not found")),
        };

        serde_json::to_string(&response).ok()
    }

    async fn handle_tool_call(&self, id: Value, params: Value) -> JsonRpcResponse {
        let call: ToolCallParams = match serde_json::from_value(params) {
            Ok(c) => c,
            Err(err) => {
                return JsonRpcResponse::err(
                    id,
                    -32602,
                    format!("invalid tools/call params: {err}"),
                );
            }
        };

        let outcome: Result<Value, String> = match call.name.as_str() {
            "open_url" => match serde_json::from_value::<OpenUrlArgs>(call.arguments) {
                Ok(args) => match self.allowlist.validate_url(&args.url) {
                    Ok(host) => self
                        .bridge
                        .open_url(&args.url, args.tab_id.as_deref())
                        .await
                        .map(|mut val| {
                            if let Some(obj) = val.as_object_mut() {
                                obj.insert("allowed_host".to_string(), json!(host));
                            }
                            val
                        })
                        .map_err(|err| err.to_string()),
                    Err(err) => Err(err.to_string()),
                },
                Err(err) => Err(format!("invalid open_url arguments: {err}")),
            },
            "snapshot_page" => match serde_json::from_value::<SnapshotArgs>(call.arguments) {
                Ok(args) => self
                    .bridge
                    .snapshot_page(args.tab_id.as_deref(), args.include_hidden)
                    .await
                    .map_err(|err| err.to_string()),
                Err(err) => Err(format!("invalid snapshot_page arguments: {err}")),
            },
            "click_element" => match serde_json::from_value::<ClickArgs>(call.arguments) {
                Ok(args) => {
                    let selector = args.selector.trim();
                    if selector.is_empty() {
                        Err("selector must not be empty".to_string())
                    } else {
                        self.bridge
                            .click_element(selector, args.tab_id.as_deref())
                            .await
                            .map_err(|err| err.to_string())
                    }
                }
                Err(err) => Err(format!("invalid click_element arguments: {err}")),
            },
            "fill_input" => match serde_json::from_value::<FillInputArgs>(call.arguments) {
                Ok(args) => {
                    let selector = args.selector.trim();
                    if selector.is_empty() {
                        Err("selector must not be empty".to_string())
                    } else {
                        self.bridge
                            .fill_input(
                                selector,
                                &args.value,
                                args.clear_first,
                                args.tab_id.as_deref(),
                            )
                            .await
                            .map_err(|err| err.to_string())
                    }
                }
                Err(err) => Err(format!("invalid fill_input arguments: {err}")),
            },
            "extract_text" => match serde_json::from_value::<ExtractTextArgs>(call.arguments) {
                Ok(args) => {
                    let capped = args.max_chars.clamp(1, MAX_EXTRACT_CHARS);
                    self.bridge
                        .extract_text(args.selector.as_deref(), capped, args.tab_id.as_deref())
                        .await
                        .map_err(|err| err.to_string())
                }
                Err(err) => Err(format!("invalid extract_text arguments: {err}")),
            },
            other => {
                return JsonRpcResponse::err(id, -32601, format!("unknown tool '{other}'"));
            }
        };

        match outcome {
            Ok(payload) => JsonRpcResponse::ok(
                id,
                json!({
                    "content": [
                        {
                            "type": "text",
                            "text": payload.to_string(),
                        }
                    ],
                    "structuredContent": payload,
                    "isError": false,
                }),
            ),
            Err(message) => JsonRpcResponse::ok(
                id,
                json!({
                    "content": [
                        {
                            "type": "text",
                            "text": message,
                        }
                    ],
                    "isError": true,
                }),
            ),
        }
    }

    /// Serves newline-delimited MCP JSON-RPC 2.0 requests from `reader` to `writer` until EOF.
    pub async fn serve_io<R, W>(&self, mut reader: R, mut writer: W) -> std::io::Result<()>
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let mut line = String::new();
        loop {
            line.clear();
            let read_bytes = reader.read_line(&mut line).await?;
            if read_bytes == 0 {
                break;
            }
            if let Some(reply) = self.handle_line(&line).await {
                writer.write_all(reply.as_bytes()).await?;
                writer.write_all(b"\n").await?;
                writer.flush().await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use fdbase_plugin_sdk::ManifestV2;

    use super::*;
    use crate::bridge::DryRunBrowserBridge;

    fn test_server() -> Result<McpBrowserServer, Box<dyn std::error::Error>> {
        let manifest: ManifestV2 = serde_json::from_str(include_str!("../fdbase-extension.json"))?;
        manifest.validate()?;
        let allowlist = DomainAllowlist::from_csv("github.com,docs.github.com")?;
        Ok(McpBrowserServer::new(
            manifest.id,
            manifest.version,
            manifest.tools,
            allowlist,
            Arc::new(DryRunBrowserBridge::new()),
        ))
    }

    #[tokio::test]
    async fn mcp_initialize_list_and_controlled_tools_flow()
    -> Result<(), Box<dyn std::error::Error>> {
        let server = test_server()?;

        let init_raw = server
            .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .await
            .ok_or("expected initialize response")?;
        let init: Value = serde_json::from_str(&init_raw)?;
        assert_eq!(
            init["result"]["protocolVersion"],
            json!(MCP_PROTOCOL_VERSION)
        );

        let list_raw = server
            .handle_line(r#"{"jsonrpc":"2.0","id":"list-1","method":"tools/list","params":{}}"#)
            .await
            .ok_or("expected tools/list response")?;
        let list: Value = serde_json::from_str(&list_raw)?;
        let tools = list["result"]["tools"]
            .as_array()
            .ok_or("tools must be array")?;
        assert_eq!(tools.len(), 5);

        // Allowlisted open_url succeeds.
        let open_raw = server
            .handle_line(
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"open_url","arguments":{"url":"https://docs.github.com/en"}}}"#,
            )
            .await
            .ok_or("expected open_url response")?;
        let open: Value = serde_json::from_str(&open_raw)?;
        assert_eq!(open["result"]["isError"], json!(false));
        assert_eq!(
            open["result"]["structuredContent"]["allowed_host"],
            json!("docs.github.com")
        );

        // Non-allowlisted open_url is blocked cleanly.
        let blocked_raw = server
            .handle_line(
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"open_url","arguments":{"url":"https://evil.example.com/"}}}"#,
            )
            .await
            .ok_or("expected blocked response")?;
        let blocked: Value = serde_json::from_str(&blocked_raw)?;
        assert_eq!(blocked["result"]["isError"], json!(true));

        // fill_input, click_element, snapshot_page, extract_text all succeed on dry-run bridge.
        for (id, name, args) in [
            (4, "fill_input", json!({"selector": "@e1", "value": "rust"})),
            (5, "click_element", json!({"selector": "@e2"})),
            (6, "snapshot_page", json!({})),
            (7, "extract_text", json!({"max_chars": 64})),
        ] {
            let req = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": name, "arguments": args }
            });
            let resp_raw = server
                .handle_line(&req.to_string())
                .await
                .ok_or("expected tool response")?;
            let resp: Value = serde_json::from_str(&resp_raw)?;
            assert_eq!(
                resp["result"]["isError"],
                json!(false),
                "tool {name} should succeed"
            );
        }

        // Notifications return no reply.
        assert!(
            server
                .handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
                .await
                .is_none()
        );
        Ok(())
    }
}
