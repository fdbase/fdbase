//! Meetings records, audio/transcript attachment upload/download, and action item HTTP routes.

use axum::Json;
use axum::extract::{Multipart, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use fdbase_proto::dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, MeetingActionItemSummary, MeetingDetail,
    MeetingSummary, UpdateMeetingActionItemRequest, UpdateMeetingRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_MEETINGS;
use fdbase_proto::{
    AppError, ErrorBody, MeetingActionItemId, MeetingId, MeetingStatus, SpaceId, SpaceRole,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::{IntoParams, ToSchema};

use std::sync::Arc;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::meetings_v2::{
    build_content_disposition, parse_byte_range, sync_meeting_to_memory,
};
use crate::state::AppState;
use crate::workflow_scheduler::fire_workflow_event_triggers_async;

/// Query parameters for `GET /api/v1/meetings`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListMeetingsQuery {
    /// Optional space ID filter.
    pub space_id: Option<SpaceId>,
    /// Optional meeting status filter.
    pub status: Option<MeetingStatus>,
    /// Optional full-text search query.
    pub q: Option<String>,
}

/// Multipart form contract for `POST /api/v1/meetings/{id}/audio`.
#[derive(Debug, ToSchema)]
// reason: schema-only multipart contract struct referenced by utoipa OpenAPI macro
#[allow(dead_code)]
pub struct UploadMeetingAudioRequest {
    /// Audio or transcript file payload (max 250 MiB).
    #[schema(value_type = String, format = Binary)]
    pub file: Vec<u8>,
}

/// Lists meetings in the caller's organization, optionally filtered by space, status, or query.
#[utoipa::path(
    get,
    path = "/api/v1/meetings",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(ListMeetingsQuery),
    responses(
        (status = 200, description = "Meeting summaries", body = [MeetingSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_meetings(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListMeetingsQuery>,
) -> ApiResult<Json<Vec<MeetingSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, query.space_id, CORE_PLUGIN_MEETINGS)
        .await?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let mut items = services
        .meetings
        .list_meetings(&principal, query.space_id, query.status, query.q.as_deref())
        .await?;
    if query.space_id.is_none() {
        let disabled_spaces = services
            .core
            .plugins
            .disabled_space_ids(principal.org_id, CORE_PLUGIN_MEETINGS)
            .await?;
        if !disabled_spaces.is_empty() {
            items.retain(|m| !disabled_spaces.contains(&m.space_id));
        }
    }
    Ok(Json(items))
}

/// Creates a new meeting record.
#[utoipa::path(
    post,
    path = "/api/v1/meetings",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    request_body = CreateMeetingRequest,
    responses(
        (status = 201, description = "Meeting created", body = MeetingDetail),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_meeting(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateMeetingRequest>,
) -> ApiResult<(StatusCode, Json<MeetingDetail>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_MEETINGS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;
    let detail = services.meetings.create_meeting(&principal, req).await?;

    let target_id = detail.meeting.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.meeting.space_id),
            Some(principal.user_id),
            "meetings.create",
            "meeting",
            Some(&target_id),
            json!({
                "title": detail.meeting.title,
                "status": detail.meeting.status,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(detail)))
}

/// Fetches a full meeting record including transcript, notes, and action items.
#[utoipa::path(
    get,
    path = "/api/v1/meetings/{id}",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    responses(
        (status = 200, description = "Meeting detail", body = MeetingDetail),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_meeting(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
) -> ApiResult<Json<MeetingDetail>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let detail = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(detail.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, detail.meeting.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(detail))
}

/// Partially updates an existing meeting record.
#[utoipa::path(
    patch,
    path = "/api/v1/meetings/{id}",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    request_body = UpdateMeetingRequest,
    responses(
        (status = 200, description = "Meeting updated", body = MeetingDetail),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_meeting(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    Json(req): Json<UpdateMeetingRequest>,
) -> ApiResult<Json<MeetingDetail>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.meeting.space_id, SpaceRole::Editor)
        .await?;
    let updated = services
        .meetings
        .update_meeting(&principal, id, req)
        .await?;
    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.meeting.space_id),
            Some(principal.user_id),
            "meetings.update",
            "meeting",
            Some(&target_id),
            json!({
                "title": updated.meeting.title,
                "status": updated.meeting.status,
                "transcription_status": updated.meeting.transcription_status,
                "summary_status": updated.meeting.summary_status,
            }),
            None,
        )
        .await;

    // Best-effort async MemoryHub sync & workflow event dispatch when transitioning into `completed`
    if existing.meeting.status != MeetingStatus::Completed
        && updated.meeting.status == MeetingStatus::Completed
    {
        let memory = std::sync::Arc::clone(&services.memory);
        let bg_principal = principal.clone();
        let bg_detail = updated.clone();
        let cancel = state.shutdown.child_token();
        state.tracker.spawn(async move {
            tokio::select! {
                _ = cancel.cancelled() => {}
                _ = sync_meeting_to_memory(&memory, &bg_principal, &bg_detail, &[]) => {}
            }
        });
        fire_workflow_event_triggers_async(
            Arc::clone(services),
            principal,
            updated.meeting.space_id,
            "meetings.completed",
            json!({
                "meeting_id": updated.meeting.id,
                "title": updated.meeting.title,
                "summary_md": updated.meeting.summary_md,
            }),
        );
    }
    Ok(Json(updated))
}

/// Deletes a meeting record and cleans up any attached audio blob.
#[utoipa::path(
    delete,
    path = "/api/v1/meetings/{id}",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    responses(
        (status = 204, description = "Meeting deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_meeting(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.meeting.space_id, SpaceRole::Editor)
        .await?;
    let space_id = services.meetings.delete_meeting(&principal, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "meetings.delete",
            "meeting",
            Some(&target_id),
            json!({ "title": existing.meeting.title }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Uploads or replaces a binary audio or transcript attachment on a meeting record.
#[utoipa::path(
    post,
    path = "/api/v1/meetings/{id}/audio",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    request_body(content = UploadMeetingAudioRequest, content_type = "multipart/form-data"),
    responses(
        (status = 200, description = "Audio attached", body = MeetingDetail),
        (status = 400, description = "Invalid multipart payload, MIME type, or file too large", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn upload_audio(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    mut multipart: Multipart,
) -> ApiResult<Json<MeetingDetail>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.meeting.space_id, SpaceRole::Editor)
        .await?;

    let mut file_payload: Option<(String, String, Vec<u8>)> = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|err| AppError::BadRequest(format!("invalid multipart payload: {err}")))?
    {
        if field.name().unwrap_or_default() == "file" {
            let filename = field
                .file_name()
                .map(str::to_string)
                .unwrap_or_else(|| "meeting-audio.bin".to_string());
            let mime_type = field.content_type().map(str::to_string).unwrap_or_else(|| {
                mime_guess::from_path(&filename)
                    .first_or_octet_stream()
                    .to_string()
            });
            let bytes = field.bytes().await.map_err(|err| {
                AppError::BadRequest(format!("failed reading uploaded audio bytes: {err}"))
            })?;
            file_payload = Some((filename, mime_type, bytes.to_vec()));
            break;
        }
    }

    let (filename, mime_type, bytes) =
        file_payload.ok_or_else(|| AppError::BadRequest("missing required field 'file'".into()))?;

    let detail = services
        .meetings
        .attach_audio_blob(&principal, id, &filename, &mime_type, bytes)
        .await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(detail.meeting.space_id),
            Some(principal.user_id),
            "meetings.audio.upload",
            "meeting",
            Some(&target_id),
            json!({
                "audio_filename": detail.meeting.audio_filename,
                "audio_mime_type": detail.meeting.audio_mime_type,
                "audio_size_bytes": detail.meeting.audio_size_bytes,
            }),
            None,
        )
        .await;

    Ok(Json(detail))
}

/// Downloads a meeting's attached audio or transcript binary payload with HTTP Range support.
#[utoipa::path(
    get,
    path = "/api/v1/meetings/{id}/audio",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    responses(
        (status = 200, description = "Raw meeting audio or transcript bytes", content_type = "application/octet-stream"),
        (status = 206, description = "Partial audio/transcript byte range", content_type = "application/octet-stream"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting or audio not found, or plugin disabled", body = ErrorBody),
        (status = 416, description = "Requested byte range not satisfiable")
    )
)]
pub async fn download_audio(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    request_headers: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.meeting.space_id, SpaceRole::Viewer)
        .await?;

    let (filename, mime_type, bytes) = services
        .meetings
        .download_audio_blob(&principal, id)
        .await?;
    let total_len = bytes.len();

    let mut headers = HeaderMap::new();
    let content_type = HeaderValue::from_str(&mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    headers.insert(header::CONTENT_TYPE, content_type);
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));

    let disposition_str = build_content_disposition(&filename);
    if let Ok(val) = HeaderValue::from_str(&disposition_str) {
        headers.insert(header::CONTENT_DISPOSITION, val);
    }

    if let Some(range_header) = request_headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
    {
        let Some((start, end_inclusive)) = parse_byte_range(range_header, total_len) else {
            if let Ok(val) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                headers.insert(header::CONTENT_RANGE, val);
            }
            return Ok((StatusCode::RANGE_NOT_SATISFIABLE, headers, Vec::new()));
        };
        let slice = bytes[start..=end_inclusive].to_vec();
        if let Ok(val) =
            HeaderValue::from_str(&format!("bytes {start}-{end_inclusive}/{total_len}"))
        {
            headers.insert(header::CONTENT_RANGE, val);
        }
        if let Ok(val) = HeaderValue::from_str(&slice.len().to_string()) {
            headers.insert(header::CONTENT_LENGTH, val);
        }
        return Ok((StatusCode::PARTIAL_CONTENT, headers, slice));
    }

    if let Ok(val) = HeaderValue::from_str(&total_len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, val);
    }
    Ok((StatusCode::OK, headers, bytes))
}

/// Creates a new action item attached to a meeting.
#[utoipa::path(
    post,
    path = "/api/v1/meetings/{id}/action-items",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    request_body = CreateMeetingActionItemRequest,
    responses(
        (status = 201, description = "Action item created", body = MeetingActionItemSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_action_item(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    Json(req): Json<CreateMeetingActionItemRequest>,
) -> ApiResult<(StatusCode, Json<MeetingActionItemSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.meeting.space_id, SpaceRole::Editor)
        .await?;
    let item = services
        .meetings
        .create_action_item(&principal, id, req)
        .await?;

    let target_id = item.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(item.space_id),
            Some(principal.user_id),
            "meetings.action_item.create",
            "meeting_action_item",
            Some(&target_id),
            json!({
                "meeting_id": item.meeting_id,
                "title": item.title,
                "priority": item.priority,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(item)))
}

/// Partially updates an existing action item on a meeting.
#[utoipa::path(
    patch,
    path = "/api/v1/meetings/{id}/action-items/{item_id}",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(
        ("id" = MeetingId, Path, description = "Meeting ID"),
        ("item_id" = MeetingActionItemId, Path, description = "Action Item ID")
    ),
    request_body = UpdateMeetingActionItemRequest,
    responses(
        (status = 200, description = "Action item updated", body = MeetingActionItemSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting or action item not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_action_item(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, item_id)): Path<(MeetingId, MeetingActionItemId)>,
    Json(req): Json<UpdateMeetingActionItemRequest>,
) -> ApiResult<Json<MeetingActionItemSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.meeting.space_id, SpaceRole::Editor)
        .await?;
    let item = services
        .meetings
        .update_action_item(&principal, id, item_id, req)
        .await?;

    let target_id = item.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(item.space_id),
            Some(principal.user_id),
            "meetings.action_item.update",
            "meeting_action_item",
            Some(&target_id),
            json!({
                "meeting_id": item.meeting_id,
                "title": item.title,
                "status": item.status,
                "priority": item.priority,
            }),
            None,
        )
        .await;

    Ok(Json(item))
}

/// Deletes an action item from a meeting.
#[utoipa::path(
    delete,
    path = "/api/v1/meetings/{id}/action-items/{item_id}",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(
        ("id" = MeetingId, Path, description = "Meeting ID"),
        ("item_id" = MeetingActionItemId, Path, description = "Action Item ID")
    ),
    responses(
        (status = 204, description = "Action item deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting or action item not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_action_item(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((id, item_id)): Path<(MeetingId, MeetingActionItemId)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.meeting.space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.meeting.space_id, SpaceRole::Editor)
        .await?;
    services
        .meetings
        .delete_action_item(&principal, id, item_id)
        .await?;

    let target_id = item_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.meeting.space_id),
            Some(principal.user_id),
            "meetings.action_item.delete",
            "meeting_action_item",
            Some(&target_id),
            json!({ "meeting_id": id }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}
