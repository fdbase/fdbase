//! Meetings v2 HTTP route handlers: structured transcript segments, PIPL single-meeting
//! speaker renaming, AI minutes generation, action-item extraction, cross-space promotion,
//! and HTTP Range / RFC 5987 audio helpers.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_mod_meetings::extract_action_candidates;
use fdbase_proto::dto::meetings::{
    ExtractMeetingActionsRequest, ExtractMeetingActionsResponse, GenerateMeetingMinutesRequest,
    GenerateMeetingMinutesResponse, MeetingDetail, MeetingTranscriptSegment, PromoteMeetingRequest,
    RenameMeetingSpeakerRequest, UpsertMeetingSegmentsRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_MEETINGS;
use fdbase_proto::{AppError, ErrorBody, MeetingId, Principal, SpaceRole};
use serde_json::json;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::meetings_ai::{ActionDraft, combine_meeting_text, create_deduped_action_items};
use crate::state::AppState;

pub(crate) use crate::routes::meetings_ai::{generate_minutes_core, sync_meeting_to_memory};

/// Lists ordered structured transcript segments for a meeting.
#[utoipa::path(
    get,
    path = "/api/v1/meetings/{id}/segments",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    responses(
        (status = 200, description = "Ordered transcript segments", body = [MeetingTranscriptSegment]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_segments(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
) -> ApiResult<Json<Vec<MeetingTranscriptSegment>>> {
    let services = state.require_services()?;
    require_meeting_access(services, &principal, id, SpaceRole::Viewer).await?;
    let segments = services.meetings.list_segments(&principal, id).await?;
    Ok(Json(segments))
}

/// Upserts (or replaces) structured transcript segments and synchronizes `transcript_md`.
#[utoipa::path(
    put,
    path = "/api/v1/meetings/{id}/segments",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    request_body = UpsertMeetingSegmentsRequest,
    responses(
        (status = 200, description = "Updated meeting detail with ordered transcript segments", body = MeetingDetail),
        (status = 400, description = "Invalid segment payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn upsert_segments(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    Json(req): Json<UpsertMeetingSegmentsRequest>,
) -> ApiResult<Json<MeetingDetail>> {
    let services = state.require_services()?;
    let existing = require_meeting_access(services, &principal, id, SpaceRole::Editor).await?;
    let replace = req.replace;
    let segments = services
        .meetings
        .upsert_segments(&principal, id, req)
        .await?;
    let detail = services.meetings.get_meeting(&principal, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.meeting.space_id),
            Some(principal.user_id),
            "meetings.segments.upsert",
            "meeting",
            Some(&target_id),
            json!({ "replace": replace, "segment_count": segments.len() }),
            None,
        )
        .await;

    Ok(Json(detail))
}

/// Renames a speaker label strictly within a single meeting (PIPL-compliant).
#[utoipa::path(
    patch,
    path = "/api/v1/meetings/{id}/speakers",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    request_body = RenameMeetingSpeakerRequest,
    responses(
        (status = 200, description = "Meeting updated with renamed speaker", body = MeetingDetail),
        (status = 400, description = "Invalid speaker labels", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn rename_speaker(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    Json(req): Json<RenameMeetingSpeakerRequest>,
) -> ApiResult<Json<MeetingDetail>> {
    let services = state.require_services()?;
    let existing = require_meeting_access(services, &principal, id, SpaceRole::Editor).await?;
    let from_label = req.from_label.clone();
    let to_label = req.to_label.clone();
    let detail = services
        .meetings
        .rename_speaker(&principal, id, req)
        .await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.meeting.space_id),
            Some(principal.user_id),
            "meetings.speakers.rename",
            "meeting",
            Some(&target_id),
            json!({ "from_label": from_label, "to_label": to_label }),
            None,
        )
        .await;

    Ok(Json(detail))
}

/// Generates structured meeting minutes (via configured LLM gateway with deterministic fallback),
/// optionally deduplicates/creates action items, and syncs extracted facts/decisions to MemoryHub.
#[utoipa::path(
    post,
    path = "/api/v1/meetings/{id}/generate-minutes",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    request_body = GenerateMeetingMinutesRequest,
    responses(
        (status = 200, description = "Generated minutes and sync receipt", body = GenerateMeetingMinutesResponse),
        (status = 400, description = "Invalid template or input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn generate_minutes(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    Json(req): Json<GenerateMeetingMinutesRequest>,
) -> ApiResult<Json<GenerateMeetingMinutesResponse>> {
    let services = state.require_services()?;
    let existing = require_meeting_access(services, &principal, id, SpaceRole::Editor).await?;
    let template = req
        .template
        .clone()
        .unwrap_or_else(|| "general".to_string());
    let resp = generate_minutes_core(
        &services.core,
        &services.meetings,
        &services.memory,
        &principal,
        id,
        req,
        state.shutdown.child_token(),
    )
    .await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.meeting.space_id),
            Some(principal.user_id),
            "meetings.generate_minutes",
            "meeting",
            Some(&target_id),
            json!({
                "template": template,
                "generation_mode": resp.generation_mode,
                "decisions_count": resp.decisions.len(),
                "created_action_items": resp.created_action_items.len(),
                "synced_memory_count": resp.synced_memory_count,
            }),
            None,
        )
        .await;

    Ok(Json(resp))
}

/// Extracts action item candidates from meeting notes/transcript and optionally persists them.
#[utoipa::path(
    post,
    path = "/api/v1/meetings/{id}/extract-actions",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Meeting ID")),
    request_body = ExtractMeetingActionsRequest,
    responses(
        (status = 200, description = "Extracted action item candidates", body = ExtractMeetingActionsResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn extract_actions(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    Json(req): Json<ExtractMeetingActionsRequest>,
) -> ApiResult<Json<ExtractMeetingActionsResponse>> {
    let services = state.require_services()?;
    let create = req.create.unwrap_or(false);
    let role = if create {
        SpaceRole::Editor
    } else {
        SpaceRole::Viewer
    };
    let detail = require_meeting_access(services, &principal, id, role).await?;

    let combined = combine_meeting_text(&detail);
    let candidates = extract_action_candidates(&combined);
    let created = if create {
        let drafts: Vec<ActionDraft> = candidates
            .iter()
            .map(|title| ActionDraft {
                title: title.clone(),
                assignee_name: None,
                priority: None,
            })
            .collect();
        create_deduped_action_items(&services.meetings, &principal, &detail, &drafts).await?
    } else {
        Vec::new()
    };

    if create {
        let target_id = id.to_string();
        let _ = services
            .core
            .audit
            .record(
                principal.org_id,
                Some(detail.meeting.space_id),
                Some(principal.user_id),
                "meetings.extract_actions",
                "meeting",
                Some(&target_id),
                json!({
                    "candidates_count": candidates.len(),
                    "created_count": created.len(),
                }),
                None,
            )
            .await;
    }

    Ok(Json(ExtractMeetingActionsResponse {
        candidates,
        created,
    }))
}

/// Promotes a meeting record to another space as an independent copy.
#[utoipa::path(
    post,
    path = "/api/v1/meetings/{id}/promote",
    tag = "Meetings",
    security(("bearer_auth" = [])),
    params(("id" = MeetingId, Path, description = "Source Meeting ID")),
    request_body = PromoteMeetingRequest,
    responses(
        (status = 201, description = "Promoted meeting copy created in target space", body = MeetingDetail),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Meeting or target space not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn promote_meeting(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<MeetingId>,
    Json(req): Json<PromoteMeetingRequest>,
) -> ApiResult<(StatusCode, Json<MeetingDetail>)> {
    let services = state.require_services()?;
    let source = require_meeting_access(services, &principal, id, SpaceRole::Viewer).await?;

    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(req.target_space_id),
            CORE_PLUGIN_MEETINGS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.target_space_id, SpaceRole::Editor)
        .await?;

    let strip_raw_audio = req.strip_raw_audio.unwrap_or(true);
    let redact_speakers = req.redact_speakers.unwrap_or(false);
    let promoted = services
        .meetings
        .promote_meeting(&principal, id, req)
        .await?;

    let target_id = promoted.meeting.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(promoted.meeting.space_id),
            Some(principal.user_id),
            "meetings.promote",
            "meeting",
            Some(&target_id),
            json!({
                "source_meeting_id": id,
                "source_space_id": source.meeting.space_id,
                "target_space_id": promoted.meeting.space_id,
                "strip_raw_audio": strip_raw_audio,
                "redact_speakers": redact_speakers,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(promoted)))
}

async fn require_meeting_access(
    services: &crate::state::RuntimeServices,
    principal: &Principal,
    id: MeetingId,
    role: SpaceRole,
) -> Result<MeetingDetail, AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_MEETINGS)
        .await?;
    let existing = services.meetings.get_meeting(principal, id).await?;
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
        .require_space_access(principal, existing.meeting.space_id, role)
        .await?;
    Ok(existing)
}

// ============================================================================
// HTTP Range & RFC 5987 Content-Disposition Helpers
// ============================================================================

/// Parses a single HTTP `Range: bytes=...` header value against `total_len` per RFC 9110 §14.1.2.
/// Returns `Some((start, end_inclusive))` on a satisfiable single range, or `None` for 416.
pub(crate) fn parse_byte_range(header_val: &str, total_len: usize) -> Option<(usize, usize)> {
    if total_len == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_str, end_str) = spec.split_once('-')?;
    let start_str = start_str.trim();
    let end_str = end_str.trim();

    if start_str.is_empty() {
        let suffix: usize = end_str.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }

    let start: usize = start_str.parse().ok()?;
    if start >= total_len {
        return None;
    }
    if end_str.is_empty() {
        return Some((start, total_len - 1));
    }
    let end: usize = end_str.parse().ok()?;
    if end < start {
        return None;
    }
    Some((start, end.min(total_len - 1)))
}

/// Builds an RFC 5987 `Content-Disposition` header value preserving UTF-8 (including CJK) names
/// alongside an ASCII fallback `filename`.
pub(crate) fn build_content_disposition(filename: &str) -> String {
    let safe_ascii: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded = percent_encode_rfc5987(filename);
    format!("attachment; filename=\"{safe_ascii}\"; filename*=UTF-8''{encoded}")
}

fn percent_encode_rfc5987(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for byte in input.as_bytes() {
        let is_attr_char = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            );
        if is_attr_char {
            out.push(*byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_byte_range_handles_standard_and_invalid_ranges() {
        assert_eq!(parse_byte_range("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_byte_range("bytes=50-999", 100), Some((50, 99)));
        assert_eq!(parse_byte_range("bytes=80-", 100), Some((80, 99)));
        assert_eq!(parse_byte_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_byte_range("bytes=-500", 100), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=100-110", 100), None);
        assert_eq!(parse_byte_range("bytes=20-10", 100), None);
        assert_eq!(parse_byte_range("bytes=-0", 100), None);
        assert_eq!(parse_byte_range("bytes=0-5, 10-15", 100), None);
        assert_eq!(parse_byte_range("items=0-5", 100), None);
        assert_eq!(parse_byte_range("bytes=0-0", 0), None);
    }

    #[test]
    fn build_content_disposition_encodes_chinese_rfc5987() {
        let header = build_content_disposition("周会录音.m4a");
        assert!(header.starts_with("attachment; filename=\""));
        assert!(header.contains("filename*=UTF-8''%E5%91%A8%E4%BC%9A%E5%BD%95%E9%9F%B3.m4a"));
    }
}
