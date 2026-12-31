//! Wire v2 JSON-RPC 2.0 frame and RPC parameter/result types.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use fdbase_proto::SpaceId;
use fdbase_proto::ToolDescriptor;
use fdbase_proto::serde_json::Value;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::manifest::ManifestV2;

/// JSON-RPC version mandated by Wire v2.
pub const WIRE_JSONRPC_VERSION: &str = "2.0";

const fn default_true() -> bool {
    true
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
