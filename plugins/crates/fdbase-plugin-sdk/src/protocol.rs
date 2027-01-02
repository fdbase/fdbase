//! Wire v2 JSON-RPC 2.0 protocol types and constants.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::manifest::ManifestV2;

/// JSON-RPC version mandated by Wire v2.
pub const WIRE_JSONRPC_VERSION: &str = "2.0";

/// Maximum WebSocket frame/message size (`16 MiB`).
pub const MAX_WIRE_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Maximum allowed inbound event recursion depth.
pub const WIRE_MAX_EVENT_DEPTH: u32 = 3;

/// JSON-RPC method invoked by the host to resolve a declarative home widget (ADR-0004 §6).
pub const WIDGET_RESOLVE_METHOD: &str = "widget.resolve";

/// Standard JSON-RPC 2.0 error codes.
pub mod rpc_code {
    pub const PARSE_ERROR: i32 = -32700;
    pub const INVALID_REQUEST: i32 = -32600;
    pub const METHOD_NOT_FOUND: i32 = -32601;
    pub const INVALID_PARAMS: i32 = -32602;
    pub const INTERNAL_ERROR: i32 = -32603;
    pub const CANCELLED: i32 = -32001;
}

/// Hashable key normalizing numeric (`i64`/`u64`) and string JSON-RPC 2.0 IDs.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WireIdKey {
    Int(i64),
    Uint(u64),
    Str(String),
}

impl WireIdKey {
    /// Extracts a normalized [`WireIdKey`] from a JSON-RPC `id` [`Value`].
    #[must_use]
    pub fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::Number(num) => {
                if let Some(i) = num.as_i64() {
                    Some(Self::Int(i))
                } else {
                    num.as_u64().map(Self::Uint)
                }
            }
            Value::String(s) => Some(Self::Str(s.clone())),
            _ => None,
        }
    }

    /// Converts this key back into a JSON [`Value`].
    #[must_use]
    pub fn to_value(&self) -> Value {
        match self {
            Self::Int(i) => Value::from(*i),
            Self::Uint(u) => Value::from(*u),
            Self::Str(s) => Value::from(s.clone()),
        }
    }
}

/// JSON-RPC 2.0 error object carried inside [`WireFrame`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireRpcError {
    pub code: i32,
    pub message: String,
}

/// Canonical Wire v2 JSON-RPC 2.0 envelope exchanged over WebSocket.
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

    /// Constructs a JSON-RPC 2.0 notification frame (no `id`).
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

    /// Constructs a JSON-RPC 2.0 success response frame preserving exact `id`.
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

    /// Constructs a JSON-RPC 2.0 error response frame preserving exact `id`.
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

pub use fdbase_ext_schema::{ToolDescriptor, ToolRiskLevel};

/// Parameters for `plugin.register` sent from plugin to host upon connecting.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<ManifestV2>,
}

/// Parameters for `tool.invoke` sent from host to plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireToolInvokeParams {
    pub tool_name: String,
    pub space_id: String,
    #[serde(default)]
    pub arguments: Value,
}

/// Result payload for `tool.invoke` returned by plugin to host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireToolResultParams {
    #[serde(default)]
    pub tool_name: Option<String>,
    pub ok: bool,
    pub summary: String,
    #[serde(default)]
    pub result_json: Value,
}

/// Parameters for `rpc.cancel` sent bidirectionally to cancel an in-flight RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireRpcCancelParams {
    pub id: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Parameters for `widget.resolve` sent from host to plugin (ADR-0004 §6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireWidgetResolveParams {
    pub space_id: String,
    pub widget_id: String,
    pub widget_type: String,
    pub size: String,
    #[serde(default)]
    pub config: Value,
}

/// Parameters for `http.invoke` sent from host to plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireHttpInvokeParams {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: HashMap<String, String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

/// Result payload for `http.invoke` returned by plugin to host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireHttpInvokeResult {
    pub status: u16,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: String,
}

/// Parameters for `channel.inbound` sent from plugin to host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireChannelInboundParams {
    pub channel: String,
    pub conversation_ref: String,
    pub sender_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    pub text: String,
    #[serde(default)]
    pub depth: u32,
    #[serde(default)]
    pub metadata: Value,
}

/// Parameters for `channel.outbound` sent from host to plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireChannelOutboundParams {
    pub channel: String,
    pub conversation_ref: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(default)]
    pub metadata: Value,
}

/// Parameters for `channel.card_action` sent from plugin to host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireChannelCardActionParams {
    pub channel: String,
    pub action_id: String,
    pub actor_id: String,
    #[serde(default)]
    pub payload: Value,
}

/// Acknowledgement returned for `channel.inbound`, `channel.outbound`, and `channel.card_action`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireChannelAck {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn wire_id_key_handles_numeric_and_string_ids() {
        let int_val = json!(42);
        let key_int = WireIdKey::from_value(&int_val).unwrap();
        assert_eq!(key_int, WireIdKey::Int(42));
        assert_eq!(key_int.to_value(), json!(42));

        let big_u64 = u64::MAX;
        let uint_val = json!(big_u64);
        let key_uint = WireIdKey::from_value(&uint_val).unwrap();
        assert_eq!(key_uint, WireIdKey::Uint(big_u64));
        assert_eq!(key_uint.to_value(), json!(big_u64));

        let str_val = json!("req-abc-1");
        let key_str = WireIdKey::from_value(&str_val).unwrap();
        assert_eq!(key_str, WireIdKey::Str("req-abc-1".to_string()));
        assert_eq!(key_str.to_value(), json!("req-abc-1"));

        assert!(WireIdKey::from_value(&json!(null)).is_none());
        assert!(WireIdKey::from_value(&json!(true)).is_none());
    }

    #[test]
    fn wire_frame_roundtrips_numeric_and_string_ids() {
        let req_num = WireFrame::request(7, "tool.invoke", json!({"tool_name": "echo"}));
        let encoded = serde_json::to_string(&req_num).unwrap();
        let decoded: WireFrame = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.id, Some(json!(7)));
        assert_eq!(decoded.method.as_deref(), Some("tool.invoke"));

        let ok_str = WireFrame::ok_result(Some(json!("req-1")), json!({"ok": true}));
        let encoded_ok = serde_json::to_string(&ok_str).unwrap();
        let decoded_ok: WireFrame = serde_json::from_str(&encoded_ok).unwrap();
        assert_eq!(decoded_ok.id, Some(json!("req-1")));
        assert_eq!(decoded_ok.result, Some(json!({"ok": true})));

        let notif = WireFrame::notification("plugin.health", json!({}));
        let encoded_notif = serde_json::to_string(&notif).unwrap();
        assert!(!encoded_notif.contains("\"id\""));
    }

    #[test]
    fn tool_risk_level_serializes_snake_case() {
        assert_eq!(
            serde_json::to_value(ToolRiskLevel::ReadOnly).unwrap(),
            json!("read_only")
        );
        assert_eq!(
            serde_json::to_value(ToolRiskLevel::WriteRequiresApproval).unwrap(),
            json!("write_requires_approval")
        );
    }
}
