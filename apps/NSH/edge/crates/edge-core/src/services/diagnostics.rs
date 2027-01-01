//! Pure-Rust diagnostics preferences, pending crash queue, feedback, and telemetry services.

use std::sync::Arc;

use crate::diagnostics::{
    CrashReport, DiagnosticsManager, DiagnosticsPreferences, DiagnosticsPreferencesPatch,
    FeedbackRequest, FeedbackResponse, RecordCrashInput, SubmitCrashInput, SubmitCrashResponse,
    TelemetryFlushRequest, TelemetryFlushResponse,
};
use crate::ipc::IpcAppState;
use crate::services::{ServiceError, ServiceResult};

fn mgr(state: &Arc<IpcAppState>) -> ServiceResult<Arc<DiagnosticsManager>> {
    state
        .resolve_diagnostics()
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn get_preferences(state: &Arc<IpcAppState>) -> ServiceResult<DiagnosticsPreferences> {
    Ok(mgr(state)?.get_preferences().await)
}

pub async fn patch_preferences(
    state: &Arc<IpcAppState>,
    patch: DiagnosticsPreferencesPatch,
) -> ServiceResult<DiagnosticsPreferences> {
    mgr(state)?
        .update_preferences(patch)
        .await
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn reset_install_id(state: &Arc<IpcAppState>) -> ServiceResult<DiagnosticsPreferences> {
    mgr(state)?
        .reset_install_id()
        .await
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn list_pending_crashes(state: &Arc<IpcAppState>) -> ServiceResult<Vec<CrashReport>> {
    mgr(state)?
        .list_pending_crashes()
        .await
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn record_crash(
    state: &Arc<IpcAppState>,
    input: RecordCrashInput,
) -> ServiceResult<Option<CrashReport>> {
    mgr(state)?
        .record_crash(input)
        .await
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn submit_pending_crash(
    state: &Arc<IpcAppState>,
    id: &str,
    input: SubmitCrashInput,
) -> ServiceResult<SubmitCrashResponse> {
    mgr(state)?
        .submit_crash(id, input.user_note, input.contact)
        .await
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn dismiss_pending_crash(state: &Arc<IpcAppState>, id: &str) -> ServiceResult<bool> {
    mgr(state)?
        .dismiss_crash(id)
        .await
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn submit_feedback(
    state: &Arc<IpcAppState>,
    req: FeedbackRequest,
) -> ServiceResult<FeedbackResponse> {
    mgr(state)?
        .submit_feedback(req)
        .await
        .map_err(ServiceError::from_diagnostics_error)
}

pub async fn flush_telemetry(
    state: &Arc<IpcAppState>,
    req: TelemetryFlushRequest,
) -> ServiceResult<TelemetryFlushResponse> {
    mgr(state)?
        .maybe_send_telemetry(req.counts, req.force)
        .await
        .map_err(ServiceError::from_diagnostics_error)
}
