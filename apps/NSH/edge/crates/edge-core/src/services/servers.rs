//! Pure-Rust server profile registry, TLS certificate inspection, and LAN discovery services.

use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;

use crate::credentials::{delete_secret_async, get_secret_async, set_secret_async};
use crate::discovery::{DiscoveredMdnsService, discover_lan_fdbase_services};
use crate::ipc::{
    AddServerRequest, InspectCertRequest, IpcAppState, ServerProfile, is_secure_server_origin,
    start_or_stop_server_compute_node,
};
use crate::services::{ServiceError, ServiceResult};
use crate::tls::{ServerCertInspectionResult, inspect_server_tls_certificate};

/// Lists all registered server profiles.
pub async fn list_servers(state: &Arc<IpcAppState>) -> Vec<ServerProfile> {
    state.servers.read().await.clone()
}

/// Registers or updates a server profile, stores any API token in the credential vault,
/// persists the profile list, and enforces P0-3 plaintext downgrade capability revocation.
pub async fn add_server(
    state: &Arc<IpcAppState>,
    req: AddServerRequest,
) -> ServiceResult<ServerProfile> {
    let id = req
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let mut has_token = false;
    if let Some(tok) = req
        .api_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        set_secret_async(&state.credentials, &format!("server:{id}:token"), tok)
            .await
            .map_err(|err| ServiceError::internal(err.to_string()))?;
        has_token = true;
    } else if get_secret_async(&state.credentials, &format!("server:{id}:token"))
        .await
        .ok()
        .flatten()
        .is_some()
    {
        has_token = true;
    }
    let clean_url = req.url.trim().trim_end_matches('/').to_string();
    let profile = ServerProfile {
        id: id.clone(),
        name: req.name.trim().to_string(),
        url: clean_url.clone(),
        pinned_cert_spki_sha256: req.pinned_cert_spki_sha256,
        has_token,
        created_at: Utc::now().to_rfc3339(),
    };
    let snapshot = {
        let mut servers = state.servers.write().await;
        if let Some(existing) = servers.iter_mut().find(|s| s.id == id) {
            let created = existing.created_at.clone();
            *existing = ServerProfile {
                created_at: created,
                ..profile.clone()
            };
        } else {
            servers.push(profile.clone());
        }
        servers.clone()
    };
    state.persist_servers_async(snapshot).await;

    // P0-3: If an existing server URL was downgraded to non-loopback plaintext http://,
    // immediately disable dangerous local capabilities and stop any active compute node for it.
    if !is_secure_server_origin(&clean_url) {
        let policies_snap = {
            let mut policies = state.server_policies.write().await;
            if let Some(pol) = policies.get_mut(&id) {
                pol.local_capabilities.local_cli_agents = false;
                pol.local_capabilities.local_model_bridge = false;
                pol.compute_enabled = false;
                Some(policies.clone())
            } else {
                None
            }
        };
        if let Some(snap) = policies_snap {
            state.persist_server_policies_async(snap).await;
        }
        if state.server_compute_nodes.read().await.contains_key(&id) {
            let _ = start_or_stop_server_compute_node(state, Some(id), false).await;
        }
    }

    Ok(profile)
}

/// Removes a server profile, stops any active compute node for it, purges its Keychain secrets,
/// clears persisted bindings/policies, and clears server-scoped Quick Ask history.
pub async fn delete_server(state: &Arc<IpcAppState>, id: &str) -> bool {
    if state.server_compute_nodes.read().await.contains_key(id) {
        let _ = start_or_stop_server_compute_node(state, Some(id.to_string()), false).await;
    }
    let (deleted, servers_snap) = {
        let mut servers = state.servers.write().await;
        let before = servers.len();
        servers.retain(|s| s.id != id);
        let deleted = servers.len() != before;
        (deleted, deleted.then(|| servers.clone()))
    };
    if let Some(snap) = servers_snap {
        state.persist_servers_async(snap).await;
    }
    let _ = delete_secret_async(&state.credentials, &format!("server:{id}:token")).await;
    let _ = delete_secret_async(&state.credentials, &format!("node:{id}:token")).await;
    let _ = delete_secret_async(&state.credentials, &format!("companion:{id}:token")).await;
    let bindings_snap = {
        let mut bindings = state.node_bindings.write().await;
        bindings.remove(id).map(|_| bindings.clone())
    };
    if let Some(snap) = bindings_snap {
        state.persist_bindings_async(snap).await;
    }
    let policies_snap = {
        let mut policies = state.server_policies.write().await;
        policies.remove(id).map(|_| policies.clone())
    };
    if let Some(snap) = policies_snap {
        state.persist_server_policies_async(snap).await;
    }
    state.quick_ask.clear_server(id).await;
    deleted
}

/// Inspects a remote server's TLS leaf certificate and returns its SPKI SHA-256 fingerprint.
pub async fn inspect_cert(req: InspectCertRequest) -> ServiceResult<ServerCertInspectionResult> {
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(5_000).clamp(500, 15_000));
    inspect_server_tls_certificate(&req.url, timeout)
        .await
        .map_err(|err| ServiceError::bad_gateway(err.to_string()))
}

/// Browses the local LAN via mDNS (`_fdbase._tcp.local.`) for FDBase server instances.
pub async fn discover_lan(timeout_ms: Option<u64>) -> Vec<DiscoveredMdnsService> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(1_200).clamp(200, 10_000));
    discover_lan_fdbase_services(timeout)
        .await
        .unwrap_or_default()
}
