//! Compute-node supervision, binding, per-server capability policies, and local discovery service.

use std::sync::Arc;

use axum::http::StatusCode;
use chrono::Utc;
use serde_json::{Value, json};
use tracing::warn;

use crate::compute_node::{
    ComputeNodeClient, ComputeNodeConfig, LocalCapabilities, normalize_node_slug,
};
use crate::credentials::{delete_secret_async, get_secret_async, set_secret_async};
use crate::discovery::{
    LocalIntelligenceDiscoveryResult, discover_local_intelligence_with_options,
};
use crate::ipc::{
    ActiveServerComputeNode, BindNodeRequest, IpcAppState, SetCapabilitiesRequest,
    StoredNodeBinding, is_secure_server_origin,
};
use crate::services::{ServiceError, ServiceResult};
use crate::task_executor::LocalTaskExecutor;

pub(crate) async fn resolve_server_ws_state(
    state: &IpcAppState,
    server_id: Option<&str>,
) -> String {
    if let Some(sid) = server_id.map(str::trim).filter(|s| !s.is_empty())
        && let Some(active) = state.server_compute_nodes.read().await.get(sid)
    {
        return active.client.status_snapshot().await.ws_state;
    }
    match state.compute_node.read().await.as_ref() {
        Some(n) => n.status_snapshot().await.ws_state,
        None => "disconnected".to_string(),
    }
}

pub(crate) async fn resolve_server_url_for_policy(
    state: &IpcAppState,
    server_id: &str,
) -> Option<String> {
    if let Some(srv) = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == server_id)
    {
        return Some(srv.url.clone());
    }
    state
        .node_bindings
        .read()
        .await
        .get(server_id)
        .map(|b| b.server_url.clone())
}

pub async fn set_capabilities(
    state: &IpcAppState,
    req: SetCapabilitiesRequest,
) -> ServiceResult<Value> {
    let mut caps = req.local_capabilities.unwrap_or_default();
    if let Some(v) = req.local_files {
        caps.local_files = v;
    }
    if let Some(v) = req.browser_automation {
        caps.browser_automation = v;
    }
    if let Some(v) = req.local_cli_agents {
        caps.local_cli_agents = v;
    }
    if let Some(v) = req.local_model_bridge {
        caps.local_model_bridge = v;
    }

    if let Some(sid) = req
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if (caps.local_cli_agents || caps.local_model_bridge)
            && let Some(url) = resolve_server_url_for_policy(state, sid).await
            && !is_secure_server_origin(&url)
        {
            let msg = "localCliAgents and localModelBridge require https:// or loopback http://";
            return Err(ServiceError::with_json_body(
                StatusCode::BAD_REQUEST,
                "INSECURE_ORIGIN",
                msg,
                json!({ "ok": false, "code": "INSECURE_ORIGIN", "error": msg }),
            ));
        }
        let policies_snap = {
            let mut policies = state.server_policies.write().await;
            let entry = policies.entry(sid.to_string()).or_default();
            entry.local_capabilities = caps;
            policies.clone()
        };
        state.persist_server_policies_async(policies_snap).await;
        if let Some(active) = state.server_compute_nodes.read().await.get(sid) {
            active.client.set_local_capabilities(caps).await;
        }
        return Ok(json!({
            "ok": true,
            "serverId": sid,
            "localCapabilities": caps,
        }));
    }

    *state.local_capabilities.write().await = caps;
    if let Some(node) = state.compute_node.read().await.as_ref() {
        node.set_local_capabilities(caps).await;
    }
    Ok(json!({ "ok": true, "localCapabilities": caps }))
}

pub async fn bind_node(state: &IpcAppState, req: BindNodeRequest) -> ServiceResult<Value> {
    let server_id = req.server_id.trim().to_string();
    let slug = normalize_node_slug(&req.slug, "desktop");
    let token = req.node_token.trim().to_string();
    if server_id.is_empty() || token.is_empty() {
        return Err(ServiceError::bad_request(
            "serverId and nodeToken are required",
        ));
    }
    let (resolved_url, resolved_pin) = {
        let servers = state.servers.read().await;
        let found = servers.iter().find(|s| s.id == server_id);
        let url = req
            .server_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_end_matches('/').to_string())
            .or_else(|| found.map(|s| s.url.clone()))
            .unwrap_or_default();
        let pin = req
            .pinned_cert_spki_sha256
            .or_else(|| found.and_then(|s| s.pinned_cert_spki_sha256.clone()));
        (url, pin)
    };
    set_secret_async(
        &state.credentials,
        &format!("node:{server_id}:token"),
        &token,
    )
    .await
    .map_err(|err| ServiceError::internal(err.to_string()))?;
    let binding = StoredNodeBinding {
        server_id: server_id.clone(),
        server_url: resolved_url,
        node_slug: slug.clone(),
        pinned_cert_spki_sha256: resolved_pin,
        bound_at: Utc::now().to_rfc3339(),
    };
    let bindings_snap = {
        let mut bindings = state.node_bindings.write().await;
        bindings.insert(server_id.clone(), binding);
        bindings.clone()
    };
    state.persist_bindings_async(bindings_snap).await;
    let ws_state = resolve_server_ws_state(state, Some(&server_id)).await;
    Ok(json!({
        "bound": true,
        "serverId": server_id,
        "nodeSlug": slug,
        "slug": slug,
        "wsState": ws_state,
    }))
}

pub async fn set_node_enabled(
    state: &Arc<IpcAppState>,
    requested_server_id: Option<String>,
    enabled: bool,
) -> ServiceResult<Value> {
    let explicit_sid = requested_server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if !enabled {
        if let Some(ref sid) = explicit_sid {
            let removed = state.server_compute_nodes.write().await.remove(sid);
            if let Some(ref active) = removed {
                active.cancel.cancel();
                let mut legacy = state.compute_node.write().await;
                if legacy
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &active.client))
                {
                    *legacy = None;
                }
            }
            let policies_snap = {
                let mut policies = state.server_policies.write().await;
                if let Some(pol) = policies.get_mut(sid) {
                    pol.compute_enabled = false;
                    Some(policies.clone())
                } else {
                    None
                }
            };
            if let Some(snap) = policies_snap {
                state.persist_server_policies_async(snap).await;
            }
        } else {
            if let Some(cancel) = state.compute_node_cancel.lock().await.take() {
                cancel.cancel();
            }
            *state.compute_node.write().await = None;
            let drained: Vec<_> = state
                .server_compute_nodes
                .write()
                .await
                .drain()
                .map(|(_, active)| active)
                .collect();
            for active in drained {
                active.cancel.cancel();
            }
        }
        let payload = json!({
            "serverId": explicit_sid,
            "state": "stopped",
            "enabled": false,
            "status": "offline",
            "wsState": "disconnected",
            "maxSlots": 4,
            "activeSlots": 0,
        });
        state.emit_event("compute_node_state", payload.clone());
        return Ok(payload);
    }

    let binding = {
        let bindings = state.node_bindings.read().await;
        if let Some(ref sid) = explicit_sid {
            bindings.get(sid).cloned()
        } else {
            bindings.values().next().cloned()
        }
    };
    let Some(binding) = binding else {
        let msg = "No compute node credentials bound for this server";
        return Err(ServiceError::with_json_body(
            StatusCode::BAD_REQUEST,
            "NODE_UNBOUND",
            msg,
            json!({ "code": "NODE_UNBOUND", "error": "NODE_UNBOUND", "message": msg }),
        ));
    };

    let (effective_url, effective_pin) = {
        let servers = state.servers.read().await;
        let profile = servers.iter().find(|s| s.id == binding.server_id);
        let url = profile
            .map(|s| s.url.clone())
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| binding.server_url.clone());
        let pin = profile
            .and_then(|s| s.pinned_cert_spki_sha256.clone())
            .or_else(|| binding.pinned_cert_spki_sha256.clone());
        (url, pin)
    };

    if !is_secure_server_origin(&effective_url) {
        let msg = "Compute node requires https:// or loopback http://";
        return Err(ServiceError::with_json_body(
            StatusCode::BAD_REQUEST,
            "INSECURE_ORIGIN",
            msg,
            json!({ "code": "INSECURE_ORIGIN", "error": "INSECURE_ORIGIN", "message": msg }),
        ));
    }

    let token = match get_secret_async(
        &state.credentials,
        &format!("node:{}:token", binding.server_id),
    )
    .await
    {
        Ok(Some(z)) => z.as_str().to_string(),
        _ => {
            let msg = "Missing stored node token";
            return Err(ServiceError::with_json_body(
                StatusCode::BAD_REQUEST,
                "NODE_UNBOUND",
                msg,
                json!({ "code": "NODE_UNBOUND", "error": "NODE_UNBOUND", "message": msg }),
            ));
        }
    };

    if let Some(prev) = state
        .server_compute_nodes
        .write()
        .await
        .remove(&binding.server_id)
    {
        prev.cancel.cancel();
    }
    if explicit_sid.is_none()
        && let Some(prev) = state.compute_node_cancel.lock().await.take()
    {
        prev.cancel();
    }

    let mut cfg = ComputeNodeConfig::default_for_server(&effective_url, "desktop_local");
    cfg.slug = binding.node_slug.clone();
    cfg.pinned_cert_spki_sha256 = effective_pin;

    let client = ComputeNodeClient::new(cfg, token)
        .map_err(|err| ServiceError::bad_request(err.to_string()))?;

    let (caps, root_strings) = {
        let policies = state.server_policies.read().await;
        if let Some(pol) = policies.get(&binding.server_id) {
            (pol.local_capabilities, pol.allowed_roots.clone())
        } else if explicit_sid.is_none() {
            (
                *state.local_capabilities.read().await,
                state.task_executor.snapshot().await.allowed_roots,
            )
        } else {
            (LocalCapabilities::default(), Vec::new())
        }
    };

    let per_server_executor = match tokio::task::spawn_blocking(move || {
        LocalTaskExecutor::new(&root_strings, 4, None)
    })
    .await
    {
        Ok(Ok(exec)) => exec,
        Ok(Err(err)) => {
            warn!(
                server_id = %binding.server_id,
                %err,
                "stored allowed_roots failed validation on startup; falling back to fail-closed empty roots"
            );
            LocalTaskExecutor::new(&[], 4, None)
                .map_err(|fatal| ServiceError::internal(fatal.to_string()))?
        }
        Err(join_err) => {
            return Err(ServiceError::internal(format!(
                "task executor init failed: {join_err}"
            )));
        }
    };

    let root_paths = per_server_executor.get_allowed_roots().await;
    client.set_local_capabilities(caps).await;
    client.set_allowed_roots(root_paths).await;
    client.attach_task_executor(per_server_executor).await;
    if let Some(ref dir) = state.data_dir {
        let _ = client
            .attach_run_spool(&binding.server_id, dir.join("run-spool"))
            .await;
    }
    let discovery = discover_local_intelligence_with_options(false).await;
    client.set_discovery_snapshot(discovery).await;
    client.attach_default_harness_dispatcher().await;

    let run_cancel = state.shutdown.token().child_token();
    let sid_wipe = binding.server_id.clone();
    let cancel_offboard = run_cancel.clone();
    let state_offboard = state.clone();
    client
        .set_offboard_handler(Arc::new(move |code, reason| {
            cancel_offboard.cancel();
            let st = state_offboard.clone();
            let sid = sid_wipe.clone();
            tokio::spawn(async move {
                let _ = delete_secret_async(&st.credentials, &format!("node:{sid}:token")).await;
                st.server_compute_nodes.write().await.remove(&sid);
                let policies_snap = {
                    let mut policies = st.server_policies.write().await;
                    if let Some(pol) = policies.get_mut(&sid) {
                        pol.compute_enabled = false;
                        Some(policies.clone())
                    } else {
                        None
                    }
                };
                if let Some(snap) = policies_snap {
                    st.persist_server_policies_async(snap).await;
                }
                st.emit_event(
                    "compute_node_state",
                    json!({
                        "serverId": sid,
                        "state": "stopped",
                        "enabled": false,
                        "wsState": "disconnected",
                        "lastError": format!("offboarded ({code}): {reason}"),
                    }),
                );
            });
        }))
        .await;

    state.server_compute_nodes.write().await.insert(
        binding.server_id.clone(),
        ActiveServerComputeNode {
            client: client.clone(),
            cancel: run_cancel.clone(),
        },
    );
    *state.compute_node.write().await = Some(client.clone());
    *state.compute_node_cancel.lock().await = Some(run_cancel.clone());

    let policies_snap = {
        let mut policies = state.server_policies.write().await;
        let entry = policies.entry(binding.server_id.clone()).or_default();
        entry.compute_enabled = true;
        policies.clone()
    };
    state.persist_server_policies_async(policies_snap).await;

    let hb_client = client.clone();
    let hb_tok = run_cancel.clone();
    tokio::spawn(async move {
        hb_client.run_heartbeat_loop(hb_tok).await;
    });
    let ws_client = client.clone();
    let ws_tok = run_cancel.clone();
    tokio::spawn(async move {
        let _ = ws_client.run_ws_loop(ws_tok).await;
    });

    let snap = client.status_snapshot().await;
    let payload = json!({
        "serverId": binding.server_id,
        "state": "running",
        "enabled": true,
        "slug": snap.slug,
        "status": "online",
        "wsState": snap.ws_state,
        "maxSlots": snap.max_slots,
        "activeSlots": snap.active_slots,
    });
    state.emit_event("compute_node_state", payload.clone());
    Ok(payload)
}

pub async fn discover_node(
    state: &IpcAppState,
    force_refresh: bool,
) -> LocalIntelligenceDiscoveryResult {
    let result = discover_local_intelligence_with_options(force_refresh).await;
    if let Some(node) = state.compute_node.read().await.as_ref() {
        node.set_discovery_snapshot(result.clone()).await;
    }
    let active_clients: Vec<_> = state
        .server_compute_nodes
        .read()
        .await
        .values()
        .map(|a| a.client.clone())
        .collect();
    for client in active_clients {
        client.set_discovery_snapshot(result.clone()).await;
    }
    result
}
