//! Pure-Rust Wire v2 JSON-RPC 2.0 SDK and Manifest v2 validator for FDBase plugins.

pub mod client;
pub mod dev;
mod dispatch;
pub mod error;
pub mod manifest;
pub mod protocol;

pub use client::{
    BoxFuture, ChannelOutboundFn, CustomRpcFn, HealthFn, HttpFn, PLUGIN_TOKEN_HEADER, ToolFn,
    WidgetResolveFn, WireClient, WireClientBuilder, WireClientConfig, WireHandle,
};
pub use dev::{
    DEV_RELOAD_METHOD, DevReloadAck, DevReloadHandshake, DevReloadSession, ManifestAuditReport,
    PermissionSummary, compute_manifest_fingerprint, validate_manifest_file, validate_manifest_str,
};
pub use error::SdkError;
pub use manifest::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_DEPENDS_ON, MAX_PUBLIC_ROUTES, ManifestV2,
    NetworkPolicy, PermissionsSpec, PgIsolationMode, PluginCapabilitySlot, PluginDriver,
    PluginGrade, PluginWidgetDecl, PluginWidgetQuickActions, ResourceQuotaSpec, RuntimeSpec,
    RuntimeTier, SchemaError, TransportType, UiSlot, VaultSecretDecl, validate_constitution,
    validate_egress_domain, validate_manifest_parent_hierarchy, validate_parent_plugin,
};
pub use protocol::{
    MAX_WIRE_FRAME_BYTES, ToolDescriptor, ToolRiskLevel, WIDGET_RESOLVE_METHOD,
    WIRE_JSONRPC_VERSION, WIRE_MAX_EVENT_DEPTH, WireChannelAck, WireChannelCardActionParams,
    WireChannelInboundParams, WireChannelOutboundParams, WireFrame, WireHttpInvokeParams,
    WireHttpInvokeResult, WireIdKey, WireRegisterParams, WireRpcCancelParams, WireRpcError,
    WireToolInvokeParams, WireToolResultParams, WireWidgetResolveParams, rpc_code,
};
