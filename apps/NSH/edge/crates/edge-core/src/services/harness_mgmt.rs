//! Local CLI/ACP harness registry, SemVer diagnostics, and disk-spooled background shell service.

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::discovery::discover_cli_diagnostics;
use crate::error::EdgeError;
use crate::harness::acp_registry::{
    UnifiedHarnessAgent, UpsertCustomHarnessRequest, acp_registry_path_for,
    discover_unified_harness_agents_for_data_dir, probe_custom_harness_agent,
    remove_custom_acp_agent_in_path, upsert_custom_acp_agent_in_path,
};
use crate::harness::own_memory::describe_harness_own_memory;
use crate::harness::zeroclaw_local::{
    BackgroundShellInfo, BackgroundShellTail, cancel_background_shell, list_background_shells,
    read_background_shell_tail,
};
use crate::ipc::IpcAppState;
use crate::services::{ServiceError, ServiceResult};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessDiagnosticsQuery {
    #[serde(default, alias = "force_refresh")]
    pub force_refresh: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundShellTailQuery {
    #[serde(default, alias = "max_bytes")]
    pub max_bytes: Option<usize>,
}

fn harness_registry_error(err: EdgeError) -> ServiceError {
    if matches!(
        &err,
        EdgeError::Harness {
            code: "INVALID_REGISTRY" | "INJECTION_BLOCKED" | "BUILTIN_IMMUTABLE",
            ..
        }
    ) {
        ServiceError::bad_request(err.to_string())
    } else {
        ServiceError::internal(err.to_string())
    }
}

pub async fn harness_registry(state: &IpcAppState) -> ServiceResult<Value> {
    let data_dir = state.data_dir.clone();
    let (agents, acp_agents) = tokio::task::spawn_blocking(move || {
        discover_unified_harness_agents_for_data_dir(data_dir.as_deref())
    })
    .await
    .map_err(|err| ServiceError::internal(format!("failed to discover harness registry: {err}")))?;
    let installed_count = agents.iter().filter(|a| a.available).count();
    let total_count = agents.len();
    let own_memory_descriptors: Vec<_> = agents
        .iter()
        .map(|a| describe_harness_own_memory(&a.id))
        .collect();
    Ok(json!({
        "updatedAt": Utc::now().to_rfc3339(),
        "source": "edge-registry",
        "l1Engines": ["zeroclaw", "claude", "codex", "pi"],
        "acpAgents": acp_agents,
        "agents": agents,
        "ownMemoryDescriptors": own_memory_descriptors,
        "installedCount": installed_count,
        "totalCount": total_count,
    }))
}

pub async fn harness_diagnostics(force_refresh: bool) -> Value {
    let diagnostics = discover_cli_diagnostics(force_refresh).await;
    let own_memory_descriptors: Vec<_> = diagnostics
        .iter()
        .map(|d| describe_harness_own_memory(&d.id))
        .collect();
    json!({
        "updatedAt": Utc::now().to_rfc3339(),
        "diagnostics": diagnostics,
        "ownMemoryDescriptors": own_memory_descriptors,
    })
}

pub async fn upsert_harness_agent(
    state: &IpcAppState,
    req: UpsertCustomHarnessRequest,
) -> ServiceResult<UnifiedHarnessAgent> {
    let reg_path = acp_registry_path_for(state.data_dir.as_deref());
    match tokio::task::spawn_blocking(move || {
        let entry = upsert_custom_acp_agent_in_path(&reg_path, req)?;
        Ok::<_, EdgeError>(probe_custom_harness_agent(entry))
    })
    .await
    {
        Ok(Ok(agent)) => Ok(agent),
        Ok(Err(err)) => Err(harness_registry_error(err)),
        Err(err) => Err(ServiceError::internal(format!(
            "failed saving custom agent: {err}"
        ))),
    }
}

pub async fn delete_harness_agent(state: &IpcAppState, id: String) -> ServiceResult<bool> {
    let reg_path = acp_registry_path_for(state.data_dir.as_deref());
    match tokio::task::spawn_blocking(move || remove_custom_acp_agent_in_path(&reg_path, &id)).await
    {
        Ok(Ok(deleted)) => Ok(deleted),
        Ok(Err(err)) => Err(harness_registry_error(err)),
        Err(err) => Err(ServiceError::internal(format!(
            "failed removing custom agent: {err}"
        ))),
    }
}

pub fn background_shells_list() -> Vec<BackgroundShellInfo> {
    list_background_shells()
}

pub async fn background_shell_tail(
    task_id: String,
    max_bytes: Option<usize>,
) -> ServiceResult<BackgroundShellTail> {
    match tokio::task::spawn_blocking(move || read_background_shell_tail(&task_id, max_bytes)).await
    {
        Ok(Ok(tail)) => Ok(tail),
        Ok(Err(err)) => {
            if matches!(
                &err,
                EdgeError::Harness {
                    code: "TASK_NOT_FOUND",
                    ..
                }
            ) {
                Err(ServiceError::not_found(err.to_string()))
            } else {
                Err(ServiceError::bad_request(err.to_string()))
            }
        }
        Err(err) => Err(ServiceError::internal(format!(
            "tail read task failed: {err}"
        ))),
    }
}

pub async fn background_shell_cancel(task_id: &str) -> ServiceResult<bool> {
    cancel_background_shell(task_id)
        .await
        .map_err(ServiceError::from_phase1_edge_error)
}
