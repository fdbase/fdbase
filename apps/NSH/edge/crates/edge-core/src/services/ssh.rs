//! SSH remote compute node registry & reachability probe service.

use std::time::Duration;

use serde::Deserialize;

use crate::ipc::IpcAppState;
use crate::services::{ServiceError, ServiceResult};
use crate::ssh_node::{SshNodeManager, SshNodeProbeResult, SshNodeTarget, validate_ssh_target};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshProbeRequest {
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
}

pub fn list_ssh_nodes(state: &IpcAppState) -> Vec<SshNodeTarget> {
    state.ssh_nodes.list()
}

pub async fn upsert_ssh_node(
    state: &IpcAppState,
    target: SshNodeTarget,
) -> ServiceResult<SshNodeTarget> {
    validate_ssh_target(&target).map_err(ServiceError::from_phase1_edge_error)?;
    let registry = state.ssh_nodes.clone();
    match tokio::task::spawn_blocking(move || registry.upsert(target)).await {
        Ok(Ok(saved)) => Ok(saved),
        Ok(Err(err)) => Err(ServiceError::from_phase1_edge_error(err)),
        Err(err) => Err(ServiceError::internal(format!(
            "ssh node upsert task failed: {err}"
        ))),
    }
}

pub async fn delete_ssh_node(state: &IpcAppState, id: String) -> ServiceResult<bool> {
    let registry = state.ssh_nodes.clone();
    match tokio::task::spawn_blocking(move || registry.remove(&id)).await {
        Ok(Ok(removed)) => Ok(removed),
        Ok(Err(err)) => Err(ServiceError::from_phase1_edge_error(err)),
        Err(err) => Err(ServiceError::internal(format!(
            "ssh node remove task failed: {err}"
        ))),
    }
}

pub async fn probe_ssh_node(
    state: &IpcAppState,
    id: &str,
    req: SshProbeRequest,
) -> ServiceResult<SshNodeProbeResult> {
    let Some(target) = state.ssh_nodes.get(id) else {
        return Err(ServiceError::not_found(format!(
            "ssh node '{id}' not found"
        )));
    };
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(10_000).clamp(500, 30_000));
    SshNodeManager::new()
        .probe_node(&target, None, timeout)
        .await
        .map_err(ServiceError::from_phase1_edge_error)
}
