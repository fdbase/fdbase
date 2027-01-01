//! Watch-folder management & preset lookup service.

use serde::Deserialize;

use crate::ipc::IpcAppState;
use crate::services::{ServiceError, ServiceResult};
use crate::watch_folder::{
    AddWatchFolderInput, WatchFolderConfig, WatchFolderPreset, WatchFolderSyncResult,
    tencent_meeting_watch_preset,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleWatchFolderRequest {
    pub enabled: bool,
}

pub async fn list_watch_folders(state: &IpcAppState) -> Vec<WatchFolderConfig> {
    state.watch_manager.list().await
}

pub async fn add_watch_folder(
    state: &IpcAppState,
    input: AddWatchFolderInput,
) -> ServiceResult<WatchFolderConfig> {
    state
        .watch_manager
        .add(input)
        .await
        .map_err(|err| ServiceError::bad_request(err.to_string()))
}

pub async fn delete_watch_folder(state: &IpcAppState, id: &str) -> ServiceResult<bool> {
    state
        .watch_manager
        .remove(id)
        .await
        .map_err(|err| ServiceError::internal(err.to_string()))
}

pub async fn sync_watch_folder(
    state: &IpcAppState,
    id: &str,
) -> ServiceResult<WatchFolderSyncResult> {
    state
        .watch_manager
        .sync_folder(id)
        .await
        .map_err(|err| ServiceError::bad_request(err.to_string()))
}

pub async fn toggle_watch_folder(
    state: &IpcAppState,
    id: &str,
    enabled: bool,
) -> ServiceResult<WatchFolderConfig> {
    match state.watch_manager.toggle(id, enabled).await {
        Ok(Some(cfg)) => Ok(cfg),
        Ok(None) => Err(ServiceError::not_found(format!(
            "watch folder '{id}' not found"
        ))),
        Err(err) => Err(ServiceError::bad_request(err.to_string())),
    }
}

pub async fn get_tencent_meeting_preset() -> ServiceResult<WatchFolderPreset> {
    match tokio::task::spawn_blocking(tencent_meeting_watch_preset).await {
        Ok(Some(preset)) => Ok(preset),
        Ok(None) => Err(ServiceError::not_found(
            "user home directory unavailable for Tencent Meeting preset",
        )),
        Err(err) => Err(ServiceError::internal(format!(
            "preset lookup failed: {err}"
        ))),
    }
}
