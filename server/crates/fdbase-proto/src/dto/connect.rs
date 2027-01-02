//! ADR-0009 Remote Connect (`core.connect`) DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{OrgId, UserId};

pub const CORE_CONNECT_PLUGIN_ID: &str = "core.connect";
pub const CONNECT_DRIVER_LAN: &str = "connect.lan";
pub const CONNECT_DRIVER_TAILSCALE: &str = "connect.tailscale";
pub const CONNECT_DRIVER_CLOUD: &str = "connect.cloud";
pub const CONNECT_DRIVER_SELF_RELAY: &str = "connect.self_relay";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeviceScope {
    Read,
    Chat,
    Approve,
    #[serde(rename = "admin.pairing")]
    AdminPairing,
}

#[must_use]
pub fn default_scopes_for_platform(platform: &str) -> Vec<DeviceScope> {
    let mut s = vec![DeviceScope::Read, DeviceScope::Chat, DeviceScope::Approve];
    if matches!(
        platform.trim().to_ascii_lowercase().as_str(),
        "cli" | "desktop" | "macos" | "linux"
    ) {
        s.push(DeviceScope::AdminPairing);
    }
    s
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectDriverRuntimeState {
    Active,
    Dormant,
    Disabled,
    Uninstalled,
    OfflineLocked,
    RecoveryLocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectRouteKind {
    Tailscale,
    Lan,
    DirectWss,
    Relay,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AdvertisedRouteView {
    pub driver_id: String,
    pub kind: ConnectRouteKind,
    pub url: String,
    pub priority: u8,
    pub direct: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectDriverView {
    pub id: String,
    pub parent_id: Option<String>,
    pub uninstallable: bool,
    pub installed: bool,
    pub self_enabled: bool,
    pub effective_enabled: bool,
    pub dormant: bool,
    pub runtime_state: ConnectDriverRuntimeState,
    pub config: Value,
    pub advertised_routes: Vec<AdvertisedRouteView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectStatusResponse {
    pub host_id: String,
    pub host_sign_pub_b64: String,
    pub identity_recovery_required: bool,
    pub offline_only: bool,
    pub dormant: bool,
    pub parent_enabled: bool,
    pub drivers: Vec<ConnectDriverView>,
    pub outbound_endpoints: Vec<Value>,
    pub netcheck: Value,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct UpdateConnectDriverRequest {
    pub enabled: Option<bool>,
    pub uninstall: Option<bool>,
    pub config: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AuthorizedDeviceView {
    pub device_id: Uuid,
    pub org_id: OrgId,
    pub owner_user_id: UserId,
    pub device_name: String,
    pub platform: String,
    pub device_pubkey: String,
    pub device_key_fingerprint: String,
    pub source: String,
    pub grant_id: Option<Uuid>,
    pub scopes: Vec<DeviceScope>,
    pub lease_until: Option<DateTime<Utc>>,
    pub session_active: bool,
    pub device_key_retained: bool,
    pub revoked_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AuthorizedDeviceListResponse {
    pub devices: Vec<AuthorizedDeviceView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConnectPairResponse {
    pub pair_id: Uuid,
    pub uri: String,
    pub short_code: String,
    pub urls: Vec<String>,
    pub expires_at: DateTime<Utc>,
}
