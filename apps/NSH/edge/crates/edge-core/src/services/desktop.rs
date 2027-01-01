//! Desktop-shell services: file cache, drop ingest, trusted network proxy, local import probe,
//! and voice dictation status/dispatch.

use std::path::Path;
use std::sync::Arc;

use axum::http::StatusCode;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::desktop_ops::{
    DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES, DesktopDropIngestRequest, DesktopDropIngestResponse,
    DesktopSnapshotAssetCache, DesktopSnapshotAudioCapture, DesktopSnapshotCompute,
    DesktopSnapshotLocalModels, DesktopSnapshotResponse, DesktopSnapshotWatchFolders,
    FileCacheClearResponse, FileCacheStatsResponse, clear_file_cache, count_audio_spool_entries,
    desktop_drop_ingest_metrics_snapshot, get_desktop_asset_cache_stats, get_file_cache_stats,
    lookup_server_bearer_async, stream_drop_ingest_to_vfs,
};
use crate::discovery::{
    LOCAL_ASR_CLI_BINARY, LOCAL_ASR_ENGINE_ID, LocalImportDryRunRequest, LocalImportDryRunResult,
    cached_local_intelligence_snapshot, probe_local_import_candidates, resolve_binary_in_path,
};
use crate::folder_trust::FolderTrustLevel;
use crate::harness::types::ConfigEffectScope;
use crate::ipc::{IPC_PROTOCOL_VERSION, IpcAppState};
use crate::quick_ask::{
    QuickAskClarifyRequest, QuickAskContextPreview, QuickAskContextRequest, QuickAskEmitFn,
    QuickAskSnapshot, QuickAskStreamRequest, QuickAskStreamResponse,
};
use crate::services::{ServiceError, ServiceResult};
use crate::tls::{
    TrustedNetworkProxyConfig, bump_runtime_config_epoch, current_runtime_config_epoch,
    get_active_network_proxy_config, load_network_proxy_config, save_network_proxy_config,
    set_active_network_proxy_config,
};

pub const MAX_VOICE_TRANSCRIPT_BYTES: usize = 32 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDictationDispatchRequest {
    pub transcript: String,
    pub cwd: String,
    #[serde(default)]
    pub engine: Option<String>,
    #[serde(default, alias = "thread_id")]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

pub fn health(state: &IpcAppState) -> Value {
    json!({
        "status": "ok",
        "protocol_version": IPC_PROTOCOL_VERSION,
        "app_version": state.app_version,
        "sidecar_version": env!("CARGO_PKG_VERSION"),
        "tls_provider": "ring",
        "credential_backend": state.credentials.backend_name(),
    })
}

pub async fn quick_ask_context(
    state: &IpcAppState,
    req: QuickAskContextRequest,
) -> QuickAskContextPreview {
    state.quick_ask.capture_context(req).await
}

pub async fn quick_ask_stream(
    state: &Arc<IpcAppState>,
    req: QuickAskStreamRequest,
) -> QuickAskStreamResponse {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return QuickAskStreamResponse::err("NO_ACTIVE_SERVER", None);
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let st_emit = state.clone();
    let emit_fn: QuickAskEmitFn = Arc::new(move |kind, val| {
        st_emit.emit_event(kind, val);
    });
    state
        .quick_ask
        .start_or_steer_stream(&server, bearer.as_deref(), req, emit_fn)
        .await
}

pub async fn quick_ask_snapshot(
    state: &IpcAppState,
    server_id: Option<String>,
) -> QuickAskSnapshot {
    let sid = match server_id {
        Some(s) if !s.trim().is_empty() => s,
        _ => state
            .servers
            .read()
            .await
            .first()
            .map(|s| s.id.clone())
            .unwrap_or_default(),
    };
    state.quick_ask.snapshot(&sid).await
}

pub async fn quick_ask_clarify(state: &Arc<IpcAppState>, req: QuickAskClarifyRequest) -> Value {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return json!({ "ok": false, "errorCode": "NO_ACTIVE_SERVER" });
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let st_emit = state.clone();
    let emit_fn: QuickAskEmitFn = Arc::new(move |kind, val| {
        st_emit.emit_event(kind, val);
    });
    serde_json::to_value(
        state
            .quick_ask
            .submit_clarify(&server, bearer.as_deref(), req, emit_fn)
            .await,
    )
    .unwrap_or_else(|_| json!({ "ok": false, "errorCode": "SERIALIZE_ERROR" }))
}

pub async fn quick_ask_clear(state: &IpcAppState, server_id: &str) -> Value {
    state.quick_ask.clear_server(server_id).await;
    json!({ "ok": true, "cleared": true })
}

pub async fn desktop_snapshot(
    state: &IpcAppState,
    server_id: Option<&str>,
) -> DesktopSnapshotResponse {
    let started = std::time::Instant::now();
    let sid = server_id.map(str::trim).filter(|s| !s.is_empty());

    let compute = {
        let bindings = state.node_bindings.read().await;
        let nodes = state.server_compute_nodes.read().await;
        let active_client = if let Some(s) = sid {
            nodes.get(s).map(|n| n.client.clone())
        } else {
            nodes.values().next().map(|n| n.client.clone())
        };
        let bound = if let Some(s) = sid {
            bindings.contains_key(s)
        } else {
            !bindings.is_empty()
        };
        if let Some(client) = active_client {
            let snap = client.status_snapshot().await;
            let state_str = if snap.ws_state == "connected" {
                "running".to_string()
            } else {
                snap.ws_state.clone()
            };
            DesktopSnapshotCompute {
                enabled: true,
                bound,
                state: state_str,
                ws_state: snap.ws_state,
                active_slots: snap.active_slots,
                max_slots: snap.max_slots,
            }
        } else {
            DesktopSnapshotCompute {
                enabled: false,
                bound,
                state: "stopped".to_string(),
                ws_state: "disconnected".to_string(),
                active_slots: 0,
                max_slots: 4,
            }
        }
    };

    let local_models = match cached_local_intelligence_snapshot().await {
        Some(disc) => {
            let healthy_engines = disc
                .local_models
                .iter()
                .filter(|m| {
                    m.status.eq_ignore_ascii_case("healthy")
                        || m.status.eq_ignore_ascii_case("online")
                })
                .count();
            let models_count: usize = disc.local_models.iter().map(|m| m.models.len()).sum();
            DesktopSnapshotLocalModels {
                engines: disc.local_models.len(),
                healthy_engines,
                models_count,
                discovered_at: Some(disc.discovered_at),
            }
        }
        None => DesktopSnapshotLocalModels {
            engines: 0,
            healthy_engines: 0,
            models_count: 0,
            discovered_at: None,
        },
    };

    let folders = state.watch_manager.list().await;
    let filtered_folders: Vec<_> = match sid {
        Some(s) => folders.into_iter().filter(|f| f.server_id == s).collect(),
        None => folders,
    };
    let watch_folders = DesktopSnapshotWatchFolders {
        total: filtered_folders.len(),
        enabled: filtered_folders.iter().filter(|f| f.enabled).count(),
        synced_count: filtered_folders
            .iter()
            .fold(0u64, |acc, f| acc.saturating_add(f.synced_count)),
        conflict_count: filtered_folders
            .iter()
            .fold(0u64, |acc, f| acc.saturating_add(f.conflict_count)),
        last_synced_at: filtered_folders
            .iter()
            .filter_map(|f| f.last_synced_at.as_ref())
            .max()
            .cloned(),
    };

    let data_dir = state.data_dir.clone();
    let cache_dir = state.resolve_file_cache_dir();
    let (audio_capture, asset_cache) = tokio::task::spawn_blocking(move || {
        let audio = count_audio_spool_entries(data_dir.as_deref());
        let cache = match cache_dir.as_deref() {
            Some(dir) => get_desktop_asset_cache_stats(dir, None),
            None => DesktopSnapshotAssetCache {
                entry_count: 0,
                total_bytes: 0,
                max_bytes: DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES,
            },
        };
        (audio, cache)
    })
    .await
    .unwrap_or((
        DesktopSnapshotAudioCapture {
            spooled_count: 0,
            spooled_bytes: 0,
        },
        DesktopSnapshotAssetCache {
            entry_count: 0,
            total_bytes: 0,
            max_bytes: DEFAULT_DESKTOP_ASSET_CACHE_MAX_BYTES,
        },
    ));

    DesktopSnapshotResponse {
        ok: true,
        generated_at: Utc::now().to_rfc3339(),
        app_version: state.app_version.clone(),
        sidecar_version: env!("CARGO_PKG_VERSION").to_string(),
        latency_ms: started.elapsed().as_millis() as u64,
        compute,
        local_models,
        watch_folders,
        audio_capture,
        asset_cache,
        drop_ingest: desktop_drop_ingest_metrics_snapshot(),
    }
}

fn cache_dir_or_err(state: &IpcAppState) -> ServiceResult<std::path::PathBuf> {
    state
        .resolve_file_cache_dir()
        .ok_or_else(|| ServiceError::internal("file cache directory not configured"))
}

pub async fn file_cache_stats(
    state: &IpcAppState,
    max_bytes: Option<u64>,
) -> ServiceResult<FileCacheStatsResponse> {
    let dir = cache_dir_or_err(state)?;
    tokio::task::spawn_blocking(move || get_file_cache_stats(&dir, max_bytes))
        .await
        .map_err(|err| ServiceError::internal(format!("file cache stats task failed: {err}")))
}

pub async fn file_cache_clear(state: &IpcAppState) -> ServiceResult<FileCacheClearResponse> {
    let dir = cache_dir_or_err(state)?;
    tokio::task::spawn_blocking(move || clear_file_cache(&dir))
        .await
        .map_err(|err| ServiceError::internal(format!("file cache clear task failed: {err}")))
}

pub async fn drop_ingest(
    state: &Arc<IpcAppState>,
    req: DesktopDropIngestRequest,
) -> ServiceResult<DesktopDropIngestResponse> {
    let server = state
        .servers
        .read()
        .await
        .iter()
        .find(|s| s.id == req.server_id)
        .cloned();
    let Some(server) = server else {
        return Err(ServiceError::with_json_body(
            StatusCode::NOT_FOUND,
            "SERVER_NOT_FOUND",
            "server not found",
            json!({ "ok": false, "errorCode": "SERVER_NOT_FOUND" }),
        ));
    };
    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let st_ev = state.clone();
    Ok(
        stream_drop_ingest_to_vfs(&server, bearer.as_deref(), req, move |ev| {
            if let Ok(payload) = serde_json::to_value(ev) {
                st_ev.emit_event("desktop_drop_ingest_progress", payload);
            }
        })
        .await,
    )
}

pub async fn import_probe(req: &LocalImportDryRunRequest) -> LocalImportDryRunResult {
    probe_local_import_candidates(req).await
}

fn proxy_payload(cfg: &TrustedNetworkProxyConfig, epoch: u64) -> Value {
    json!({
        "config": cfg,
        "configEpoch": epoch,
        "effectScope": ConfigEffectScope::ReconnectRequired,
    })
}

pub fn network_proxy_get(state: &IpcAppState) -> Value {
    let active = get_active_network_proxy_config();
    let cfg = if active.enabled || active.updated_at.is_some() {
        active
    } else if let Some(ref dir) = state.data_dir {
        let loaded = load_network_proxy_config(Path::new(dir));
        if loaded.enabled {
            let _ = set_active_network_proxy_config(loaded.clone());
        }
        loaded
    } else {
        active
    };
    proxy_payload(&cfg, current_runtime_config_epoch())
}

pub async fn network_proxy_set(
    state: &IpcAppState,
    req: TrustedNetworkProxyConfig,
) -> ServiceResult<Value> {
    let saved = match state.data_dir.clone() {
        Some(dir) => tokio::task::spawn_blocking(move || save_network_proxy_config(&dir, req))
            .await
            .map_err(|err| {
                ServiceError::internal(format!("network proxy save task failed: {err}"))
            })?,
        None => set_active_network_proxy_config(req),
    };
    let cfg = saved.map_err(ServiceError::from_phase1_edge_error)?;
    let epoch = bump_runtime_config_epoch();
    state.emit_event(
        "runtime_config_changed",
        json!({
            "configEpoch": epoch,
            "effectScope": ConfigEffectScope::ReconnectRequired,
            "reason": "network_proxy_updated",
            "changedKeys": ["networkProxy", "customCaPath"],
        }),
    );
    Ok(proxy_payload(&cfg, epoch))
}

pub async fn voice_dictation_status() -> Value {
    let (available, engine_id, models) = match cached_local_intelligence_snapshot()
        .await
        .and_then(|snap| snap.local_asr)
    {
        Some(asr) => (asr.available, asr.engine, asr.models),
        None => {
            let found = tokio::task::spawn_blocking(|| {
                resolve_binary_in_path(LOCAL_ASR_CLI_BINARY).is_some()
            })
            .await
            .unwrap_or(false);
            (found, LOCAL_ASR_ENGINE_ID.to_string(), Vec::new())
        }
    };
    json!({
        "available": available,
        "engineId": engine_id,
        "models": models,
        "readyForDispatch": true,
    })
}

pub async fn voice_dictation_dispatch(
    state: &IpcAppState,
    req: VoiceDictationDispatchRequest,
) -> ServiceResult<Value> {
    if req.transcript.len() > MAX_VOICE_TRANSCRIPT_BYTES {
        return Err(ServiceError::bad_request(format!(
            "transcript exceeds maximum size of {MAX_VOICE_TRANSCRIPT_BYTES} bytes"
        )));
    }
    let prompt: String = req
        .transcript
        .trim()
        .chars()
        .filter(|&c| c == '\n' || c == '\t' || !c.is_control())
        .collect();
    if prompt.is_empty() {
        return Err(ServiceError::bad_request("transcript must not be empty"));
    }
    let cwd = req.cwd.trim().to_string();
    if cwd.is_empty() {
        return Err(ServiceError::bad_request("cwd must not be empty"));
    }
    state
        .folder_trust
        .check_access(Path::new(&cwd), FolderTrustLevel::Standard)
        .map_err(ServiceError::from_phase1_edge_error)?;
    let engine = match req
        .engine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(explicit) => {
            let valid = explicit.len() <= 64
                && explicit
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            if !valid {
                return Err(ServiceError::bad_request(
                    "engine must be a valid identifier",
                ));
            }
            explicit.to_string()
        }
        None => {
            let guard = state.fallback_router.read().await;
            guard
                .select_primary(Utc::now())
                .map(|p| p.engine.clone())
                .unwrap_or_else(|| "claude".to_string())
        }
    };
    let mut payload = json!({
        "accepted": true,
        "engine": engine,
        "cwd": cwd,
        "prompt": prompt,
        "threadId": req.thread_id,
    });
    if let Some(model) = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert("model".to_string(), Value::String(model.to_string()));
    }
    state.emit_event("voice_dictation_dispatched", payload.clone());
    Ok(payload)
}
