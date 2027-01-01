//! PTY terminal & supervised Agent Shim lifecycle service.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::http::StatusCode;
use base64::Engine as _;
use serde::Deserialize;
use serde_json::json;
#[cfg(unix)]
use sha2::{Digest, Sha256};

use crate::agent_shim::{AgentShimHost, ShimSessionInfo, ShimSignalKind, ShimSpawnConfig};
#[cfg(unix)]
use crate::credentials::ensure_private_dir;
use crate::folder_trust::FolderTrustLevel;
use crate::ipc::IpcAppState;
use crate::pty::{PtySessionInfo, PtySpawnConfig};
use crate::services::{ServiceError, ServiceResult};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnRequest {
    pub cwd: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub worktree_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyInputRequest {
    #[serde(default)]
    pub data_b64: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyResizeRequest {
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShimSpawnRequest {
    #[serde(default, alias = "session_id")]
    pub session_id: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default, alias = "socket_path")]
    pub socket_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShimResolveHitlRequest {
    pub request_id: String,
    pub decision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShimSignalRequest {
    pub signal: ShimSignalKind,
}

pub async fn pty_spawn(state: &IpcAppState, req: PtySpawnRequest) -> ServiceResult<PtySessionInfo> {
    let config = PtySpawnConfig {
        session_id: req.session_id,
        cwd: PathBuf::from(req.cwd),
        command: req.command,
        args: req.args,
        cols: req.cols.unwrap_or(120),
        rows: req.rows.unwrap_or(36),
        env: req.env,
        worktree_id: req.worktree_id,
    };
    let pty_manager = state.pty_manager.clone();
    let folder_trust = state.folder_trust.clone();
    match tokio::task::spawn_blocking(move || pty_manager.spawn(config, &folder_trust)).await {
        Ok(Ok(info)) => Ok(info),
        Ok(Err(err)) => Err(ServiceError::from_phase1_edge_error(err)),
        Err(err) => Err(ServiceError::internal(format!(
            "failed to spawn PTY task: {err}"
        ))),
    }
}

pub fn pty_list_sessions(state: &IpcAppState) -> Vec<PtySessionInfo> {
    state.pty_manager.list_sessions()
}

pub fn pty_input(
    state: &IpcAppState,
    session_id: &str,
    req: PtyInputRequest,
) -> ServiceResult<usize> {
    let bytes = if let Some(b64) = req.data_b64 {
        base64::engine::general_purpose::STANDARD
            .decode(&b64)
            .map_err(|err| ServiceError::bad_request(format!("invalid base64 payload: {err}")))?
    } else if let Some(text) = req.text {
        text.into_bytes()
    } else {
        return Err(ServiceError::bad_request(
            "either 'dataB64' or 'text' must be provided",
        ));
    };

    state
        .pty_manager
        .write_input(session_id, &bytes)
        .map_err(ServiceError::from_phase1_edge_error)?;
    Ok(bytes.len())
}

pub fn pty_resize(
    state: &IpcAppState,
    session_id: &str,
    req: PtyResizeRequest,
) -> ServiceResult<()> {
    state
        .pty_manager
        .resize(session_id, req.cols, req.rows)
        .map_err(ServiceError::from_phase1_edge_error)
}

pub fn pty_close(state: &IpcAppState, session_id: &str) -> ServiceResult<bool> {
    state
        .pty_manager
        .close(session_id)
        .map_err(ServiceError::from_phase1_edge_error)
}

fn resolve_shim_socket_path(
    state: &IpcAppState,
    session_id: &str,
    explicit: Option<&str>,
) -> PathBuf {
    if let Some(path) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let pb = PathBuf::from(path);
        #[cfg(unix)]
        if let Some(parent) = pb.parent() {
            let _ = ensure_private_dir(parent);
        }
        return pb;
    }
    let base_dir = state
        .data_dir
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("fdbase-edge"));
    let candidate = base_dir.join("shims").join(format!("{session_id}.sock"));
    #[cfg(unix)]
    {
        if candidate.as_os_str().len() >= 96 {
            use std::fmt::Write as _;
            use std::os::unix::fs::MetadataExt;
            let scope_id = std::fs::metadata(&base_dir)
                .map(|m| m.uid())
                .unwrap_or_else(|_| std::process::id());
            let mut hasher = Sha256::new();
            hasher.update(base_dir.to_string_lossy().as_bytes());
            hasher.update(b":");
            hasher.update(session_id.as_bytes());
            let digest = hasher.finalize();
            let mut short_hash = String::with_capacity(16);
            for b in &digest[..8] {
                let _ = write!(&mut short_hash, "{b:02x}");
            }
            let short_dir = PathBuf::from(format!("/tmp/fdbase-shims-{scope_id}"));
            let _ = ensure_private_dir(&short_dir);
            return short_dir.join(format!("{short_hash}.sock"));
        }
        if let Some(parent) = candidate.parent() {
            let _ = ensure_private_dir(parent);
        }
    }
    candidate
}

pub async fn shim_spawn(
    state: &IpcAppState,
    req: ShimSpawnRequest,
) -> ServiceResult<ShimSessionInfo> {
    let command = req.command.trim();
    let cwd = req.cwd.trim();
    if command.is_empty() || cwd.is_empty() {
        return Err(ServiceError::bad_request(
            "shim spawn requires non-empty command and cwd",
        ));
    }
    if let Err(err) = state
        .folder_trust
        .check_access(Path::new(cwd), FolderTrustLevel::Standard)
    {
        let msg = err.to_string();
        return Err(ServiceError::with_json_body(
            StatusCode::FORBIDDEN,
            "FOLDER_UNTRUSTED",
            msg.clone(),
            json!({ "error": msg, "code": "FOLDER_UNTRUSTED" }),
        ));
    }
    let session_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let socket_path = resolve_shim_socket_path(state, &session_id, req.socket_path.as_deref());
    let mut cfg = ShimSpawnConfig::new(command.to_string(), req.args, socket_path);
    cfg.session_id = session_id;
    cfg.cwd = Some(PathBuf::from(cwd));
    cfg.env = req.env;
    let host = Arc::new(
        AgentShimHost::spawn(cfg)
            .await
            .map_err(ServiceError::from_phase1_edge_error)?,
    );
    let info = host.info();
    if let Err(err) = state.shim_registry.register(host.clone()) {
        let _ = host.send_signal(ShimSignalKind::Kill);
        return Err(ServiceError::from_phase1_edge_error(err));
    }
    if let Ok(payload) = serde_json::to_value(&info) {
        state.emit_event("shim_session_started", payload);
    }
    Ok(info)
}

pub fn shim_list_sessions(state: &IpcAppState) -> Vec<ShimSessionInfo> {
    state.shim_registry.list_sessions()
}

pub fn shim_resolve_hitl(
    state: &IpcAppState,
    session_id: &str,
    req: ShimResolveHitlRequest,
) -> ServiceResult<bool> {
    let Some(host) = state.shim_registry.get_session(session_id) else {
        return Err(ServiceError::not_found(format!(
            "shim session '{session_id}' not found"
        )));
    };
    host.resolve_hitl(&req.request_id, &req.decision)
        .map_err(ServiceError::from_phase1_edge_error)
}

pub fn shim_signal(
    state: &IpcAppState,
    session_id: &str,
    signal: ShimSignalKind,
) -> ServiceResult<()> {
    let Some(host) = state.shim_registry.get_session(session_id) else {
        return Err(ServiceError::not_found(format!(
            "shim session '{session_id}' not found"
        )));
    };
    host.send_signal(signal)
        .map_err(ServiceError::from_phase1_edge_error)
}
