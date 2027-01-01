//! In-process native `edge-audio` facade with PIPL compliance enforcement & spool management.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use edge_audio::capture::CaptureMode;
use edge_audio::minutes::{
    MeetingTranscriptExport, StructuredMeetingMinutesPayload, TranscriptSegment,
    build_structured_minutes_payload, export_meeting_transcript, segments_from_audio_chunks,
};
use edge_audio::spool::{SaveSpooledAudioParams, SpooledAudioEntry};
use edge_audio::{
    AudioEngine, RecordingConsentMode, StartCaptureRequest, StopCaptureResult,
    compliance_notice_text,
};
use edge_core::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
    lookup_server_bearer_async,
};
use edge_core::ipc::IpcAppState;

/// Metadata captured when starting a recording session so `stop_capture` can persist the
/// finalized audio file into `edge-audio`'s offline spool with full context.
#[derive(Debug, Clone)]
pub struct ActiveCaptureMeta {
    pub server_id: String,
    pub title: String,
    pub space_slug: Option<String>,
    pub meeting_id: Option<String>,
    pub capture_mode: CaptureMode,
    pub consent_mode: RecordingConsentMode,
}

/// UI-friendly audio device entry matching `apps/NSH/src/lib/types.ts#AudioDevice`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NshAudioDevice {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub is_default: bool,
    pub sample_rate: u32,
    pub channels: u16,
}

/// Maps `edge-audio`'s raw device kind (`"input"` | `"system_loopback"`) to the desktop UI kind
/// while preserving `"system_loopback"` instead of collapsing all devices to `"mic"`.
pub fn normalize_device_kind(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "input" | "mic" => "mic".to_string(),
        "system_loopback" | "system" | "loopback" => "system_loopback".to_string(),
        other => other.to_string(),
    }
}

/// UI-friendly audio status matching `apps/NSH/src/lib/types.ts#AudioStatus`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NshAudioStatus {
    pub recording: bool,
    pub active: bool,
    pub paused: bool,
    pub mode: Option<CaptureMode>,
    pub consent_mode: Option<String>,
    pub enable_cross_meeting_voiceprint: bool,
    pub duration_sec: u64,
    pub spool_pending_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tap_fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meeting_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_spool_id: Option<String>,
    pub tcc_permission_suspected: bool,
}

/// UI-friendly spool item matching `apps/NSH/src/lib/types.ts#AudioSpoolItem`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NshAudioSpoolItem {
    pub id: String,
    pub server_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meeting_id: Option<String>,
    pub created_at: String,
    pub size_bytes: u64,
    pub status: &'static str,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NshAudioStartInput {
    pub server_id: Option<String>,
    pub title: Option<String>,
    pub space_slug: Option<String>,
    pub meeting_id: Option<String>,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub mode: Option<String>,
    pub capture_mode: Option<String>,
    pub consent_mode: Option<String>,
    #[serde(default)]
    pub encode_flac: bool,
    #[serde(default)]
    pub enable_cross_meeting_voiceprint: bool,
    pub target_process_bundle_id: Option<String>,
}

pub async fn list_devices(audio: Arc<AudioEngine>) -> Result<Vec<NshAudioDevice>, String> {
    let raw = tokio::task::spawn_blocking(move || audio.list_devices())
        .await
        .map_err(|e| format!("audio device task failed: {e}"))?
        .map_err(|e| e.to_string())?;
    Ok(raw
        .into_iter()
        .map(|d| NshAudioDevice {
            id: d.id,
            name: d.name,
            kind: normalize_device_kind(&d.kind),
            is_default: d.is_default,
            sample_rate: d.sample_rate,
            channels: d.channels,
        })
        .collect())
}

pub async fn status(audio: &Arc<AudioEngine>, state: &Arc<IpcAppState>) -> NshAudioStatus {
    status_for_server(audio, state, None).await
}

pub async fn status_for_server(
    audio: &Arc<AudioEngine>,
    state: &Arc<IpcAppState>,
    preferred_server_id: Option<&str>,
) -> NshAudioStatus {
    let snap = audio.status().await;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let duration_sec = snap
        .started_at_ms
        .map(|s| now_ms.saturating_sub(s) / 1000)
        .unwrap_or(0);
    let active_sid = preferred_server_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| snap.server_id.clone())
        .or_else(|| {
            state
                .servers
                .try_read()
                .ok()
                .and_then(|s| s.first().map(|x| x.id.clone()))
        })
        .or_else(|| Some("local".to_string()));
    let spool_pending_count = if let Some(sid) = active_sid {
        let a = audio.clone();
        tokio::task::spawn_blocking(move || a.spool().list(&sid).map(|v| v.len()).unwrap_or(0))
            .await
            .unwrap_or(0)
    } else {
        0
    };
    let consent_mode = snap.consent_mode.map(|c| match c {
        RecordingConsentMode::ExplicitBanner => "explicit_banner".to_string(),
        RecordingConsentMode::AnnouncedNotice => "announced".to_string(),
        RecordingConsentMode::LocalPrivate => "local_private".to_string(),
    });
    NshAudioStatus {
        recording: snap.active,
        active: snap.active,
        paused: snap.paused,
        mode: snap.capture_mode,
        consent_mode,
        enable_cross_meeting_voiceprint: false,
        duration_sec,
        spool_pending_count,
        session_id: snap.session_id,
        server_id: snap.server_id,
        started_at_ms: snap.started_at_ms,
        tap_fallback_reason: snap.tap_fallback_reason,
        meeting_id: None,
        last_spool_id: None,
        tcc_permission_suspected: snap.tcc_permission_suspected,
    }
}

pub async fn start_capture(
    audio: &Arc<AudioEngine>,
    state: &Arc<IpcAppState>,
    meta_slot: &tokio::sync::Mutex<Option<ActiveCaptureMeta>>,
    input: NshAudioStartInput,
) -> Result<NshAudioStatus, (&'static str, String)> {
    if input.enable_cross_meeting_voiceprint {
        return Err((
            "PERMISSION_DENIED",
            "enableCrossMeetingVoiceprint is hard-locked to false (PIPL compliance redline)"
                .to_string(),
        ));
    }

    let consent_raw = input
        .consent_mode
        .as_deref()
        .unwrap_or("explicit_banner")
        .trim()
        .to_ascii_lowercase();
    let consent_mode = match consent_raw.as_str() {
        "explicit_banner" => RecordingConsentMode::ExplicitBanner,
        "announced" | "announced_notice" => RecordingConsentMode::AnnouncedNotice,
        "local_private" => RecordingConsentMode::LocalPrivate,
        other => {
            return Err((
                "INVALID_INPUT",
                format!("unsupported PIPL consentMode '{other}'"),
            ));
        }
    };

    let mode_raw = input
        .mode
        .as_deref()
        .or(input.capture_mode.as_deref())
        .unwrap_or("mic")
        .trim()
        .to_ascii_lowercase();
    let capture_mode = match mode_raw.as_str() {
        "system_and_mic" | "systemandmic" | "dual" => CaptureMode::SystemAndMic,
        _ => CaptureMode::Mic,
    };

    let server_id = match input.server_id.filter(|s| !s.trim().is_empty()) {
        Some(sid) => sid,
        None => state
            .servers
            .read()
            .await
            .first()
            .map(|s| s.id.clone())
            .unwrap_or_else(|| "local".to_string()),
    };

    let title = input
        .title
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Meeting Recording".to_string());
    let space_slug = input.space_slug.clone();
    let meeting_id = input
        .meeting_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let req = StartCaptureRequest {
        server_id: server_id.clone(),
        title: title.clone(),
        space_slug: space_slug.clone(),
        device_name: input.device_name.or(input.device_id),
        capture_mode,
        encode_flac: input.encode_flac,
        consent_mode,
        enable_cross_meeting_voiceprint: false,
        target_process_bundle_id: input.target_process_bundle_id,
        chunk_target_ms: None,
        chunk_max_ms: None,
    };

    audio
        .start_capture(req)
        .await
        .map_err(|e| ("AUDIO_UNAVAILABLE", e.to_string()))?;
    *meta_slot.lock().await = Some(ActiveCaptureMeta {
        server_id: server_id.clone(),
        title,
        space_slug,
        meeting_id: meeting_id.clone(),
        capture_mode,
        consent_mode,
    });
    let mut st = status_for_server(audio, state, Some(&server_id)).await;
    st.meeting_id = meeting_id;
    Ok(st)
}

/// Persists a finalized [`StopCaptureResult`] into `edge-audio`'s offline disk spool so
/// `audioSpoolList` / `audioSpoolRetry` / `audioSpoolDelete` work end-to-end.
pub async fn persist_stop_result_to_spool(
    audio: &Arc<AudioEngine>,
    stop_res: &StopCaptureResult,
    meta: &ActiveCaptureMeta,
) -> Result<Option<SpooledAudioEntry>, (&'static str, String)> {
    let (mime_type, audio_path) = match stop_res
        .flac_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(flac) => ("audio/flac", flac.to_string()),
        None => ("audio/wav", stop_res.wav_path.clone()),
    };

    if audio_path.trim().is_empty() {
        return Ok(None);
    }

    let bytes = tokio::fs::read(&audio_path).await.map_err(|e| {
        (
            "AUDIO_SPOOL_ERROR",
            format!("failed reading finalized recording '{audio_path}': {e}"),
        )
    })?;
    if bytes.is_empty() {
        return Ok(None);
    }

    let audio_ref = audio.clone();
    let server_id = meta.server_id.clone();
    let title = meta.title.clone();
    let space_slug = meta.space_slug.clone();
    let meeting_id = meta.meeting_id.clone();
    let capture_mode = meta.capture_mode;
    let channel_layout = stop_res.channel_layout;
    let duration_ms = Some(stop_res.duration_ms);
    let mime = mime_type.to_string();

    let entry = tokio::task::spawn_blocking(move || {
        audio_ref.spool().save_bytes_with_layout_and_meeting(
            SaveSpooledAudioParams {
                server_id: &server_id,
                title: &title,
                space_slug,
                mime_type: &mime,
                bytes: &bytes,
                duration_ms,
                capture_mode,
            },
            Some(channel_layout),
            meeting_id,
        )
    })
    .await
    .map_err(|e| ("AUDIO_SPOOL_ERROR", format!("spool save join failed: {e}")))?
    .map_err(|e| ("AUDIO_SPOOL_ERROR", e.to_string()))?;

    Ok(Some(entry))
}

pub async fn stop_capture(
    audio: &Arc<AudioEngine>,
    state: &Arc<IpcAppState>,
    meta_slot: &tokio::sync::Mutex<Option<ActiveCaptureMeta>>,
) -> Result<NshAudioStatus, (&'static str, String)> {
    let pre_snap = audio.status().await;
    let captured_meta = meta_slot.lock().await.take();
    let stop_res = audio
        .stop_capture()
        .await
        .map_err(|e| ("AUDIO_UNAVAILABLE", e.to_string()))?;

    let fallback_server_id = pre_snap
        .server_id
        .clone()
        .or_else(|| {
            state
                .servers
                .try_read()
                .ok()
                .and_then(|s| s.first().map(|x| x.id.clone()))
        })
        .unwrap_or_else(|| "local".to_string());

    let effective_meta = captured_meta.unwrap_or(ActiveCaptureMeta {
        server_id: fallback_server_id,
        title: "Meeting Recording".to_string(),
        space_slug: None,
        meeting_id: None,
        capture_mode: pre_snap.capture_mode.unwrap_or(CaptureMode::Mic),
        consent_mode: stop_res.consent_mode,
    });

    let saved = persist_stop_result_to_spool(audio, &stop_res, &effective_meta).await?;
    let mut st = status_for_server(audio, state, Some(&effective_meta.server_id)).await;
    st.duration_sec = stop_res.duration_ms / 1000;
    st.session_id = Some(stop_res.session_id);
    st.meeting_id = effective_meta.meeting_id;
    st.last_spool_id = saved.map(|e| e.id);
    st.tcc_permission_suspected = stop_res.tcc_permission_suspected;
    Ok(st)
}

/// Pauses the active dual-track or mic recording session without finalizing WAV.
pub async fn pause_capture(
    audio: &Arc<AudioEngine>,
    state: &Arc<IpcAppState>,
) -> Result<NshAudioStatus, (&'static str, String)> {
    audio
        .pause_capture()
        .await
        .map_err(|e| ("AUDIO_UNAVAILABLE", e.to_string()))?;
    Ok(status(audio, state).await)
}

/// Resumes a paused recording session.
pub async fn resume_capture(
    audio: &Arc<AudioEngine>,
    state: &Arc<IpcAppState>,
) -> Result<NshAudioStatus, (&'static str, String)> {
    audio
        .resume_capture()
        .await
        .map_err(|e| ("AUDIO_UNAVAILABLE", e.to_string()))?;
    Ok(status(audio, state).await)
}

/// Input payload for exporting an offline meeting transcript.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTranscriptRequest {
    pub session_id: Option<String>,
    pub server_id: Option<String>,
    pub spool_id: Option<String>,
    pub title: Option<String>,
    pub consent_mode: Option<String>,
    #[serde(default)]
    pub segments: Vec<TranscriptSegment>,
}

/// Input payload for generating structured meeting minutes + action-item Table rows + MemoryHub proposals.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildMinutesRequest {
    pub session_id: Option<String>,
    pub title: Option<String>,
    pub space_slug: Option<String>,
    pub consent_mode: Option<String>,
    #[serde(default)]
    pub enable_cross_meeting_voiceprint: bool,
    #[serde(default)]
    pub segments: Vec<TranscriptSegment>,
}

fn parse_consent_mode(raw: Option<&str>) -> Result<RecordingConsentMode, (&'static str, String)> {
    match raw
        .unwrap_or("explicit_banner")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "explicit_banner" => Ok(RecordingConsentMode::ExplicitBanner),
        "announced" | "announced_notice" => Ok(RecordingConsentMode::AnnouncedNotice),
        "local_private" => Ok(RecordingConsentMode::LocalPrivate),
        other => Err((
            "INVALID_INPUT",
            format!("unsupported PIPL consentMode '{other}'"),
        )),
    }
}

/// Export result returned to NSH UI including the real on-disk Markdown `filePath`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NshTranscriptExport {
    #[serde(flatten)]
    pub export: MeetingTranscriptExport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
}

fn sanitize_export_stem(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(96)
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        format!("transcript-{}", uuid::Uuid::new_v4().simple())
    } else {
        trimmed.to_string()
    }
}

fn persist_transcript_markdown(
    recordings_dir: &std::path::Path,
    session_id: &str,
    markdown: &str,
) -> Result<std::path::PathBuf, (&'static str, String)> {
    use std::io::Write as _;

    let exports_dir = recordings_dir.join("exports");
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        match std::fs::symlink_metadata(&exports_dir) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                return Err((
                    "AUDIO_EXPORT_ERROR",
                    format!(
                        "export directory '{}' must be a real directory",
                        exports_dir.display()
                    ),
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&exports_dir)
                    .map_err(|err| {
                        (
                            "AUDIO_EXPORT_ERROR",
                            format!("failed creating exports dir: {err}"),
                        )
                    })?;
            }
            Err(err) => {
                return Err((
                    "AUDIO_EXPORT_ERROR",
                    format!("failed inspecting exports dir: {err}"),
                ));
            }
        }
        let _ = std::fs::set_permissions(&exports_dir, std::fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(&exports_dir).map_err(|err| {
            (
                "AUDIO_EXPORT_ERROR",
                format!("failed creating exports dir: {err}"),
            )
        })?;
    }

    let safe_stem = sanitize_export_stem(session_id);
    let target_path = exports_dir.join(format!("{safe_stem}.md"));
    if let Ok(meta) = std::fs::symlink_metadata(&target_path)
        && meta.file_type().is_symlink()
    {
        return Err((
            "AUDIO_EXPORT_ERROR",
            format!(
                "refusing to write export symlink '{}'",
                target_path.display()
            ),
        ));
    }

    let tmp_path = exports_dir.join(format!(
        "{safe_stem}.tmp.{}.md",
        uuid::Uuid::new_v4().simple()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(markdown.as_bytes())?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp_path, &target_path)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err((
            "AUDIO_EXPORT_ERROR",
            format!("failed writing exported transcript: {err}"),
        ));
    }

    Ok(target_path)
}

/// Exports an offline segmented meeting transcript (JSON + Markdown) and writes the Markdown file
/// to `<recordings_dir>/exports/<sessionId>.md`. When `segments` is empty and `serverId` + `spoolId`
/// are provided, streams the spooled WAV through `StreamingAudioChunker` to derive timestamped segments.
pub async fn export_transcript(
    audio: &Arc<AudioEngine>,
    req: ExportTranscriptRequest,
) -> Result<NshTranscriptExport, (&'static str, String)> {
    let consent_mode = parse_consent_mode(req.consent_mode.as_deref())?;
    let title = req
        .title
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Meeting Recording".to_string());

    let (session_id, segments) = if !req.segments.is_empty() {
        let sid = req
            .session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("cap-{}", uuid::Uuid::new_v4().simple()));
        (sid, req.segments)
    } else if let (Some(server_id), Some(spool_id)) = (req.server_id, req.spool_id) {
        let audio_ref = audio.clone();
        let sid_copy = spool_id.clone();
        let chunks = tokio::task::spawn_blocking(move || {
            audio_ref.chunk_spooled_recording(&server_id, &spool_id, None, None)
        })
        .await
        .map_err(|e| ("AUDIO_TRANSCRIPT_ERROR", format!("chunk task failed: {e}")))?
        .map_err(|e| ("AUDIO_TRANSCRIPT_ERROR", e.to_string()))?;
        (sid_copy, segments_from_audio_chunks(&chunks))
    } else {
        let sid = req
            .session_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "empty-session".to_string());
        (sid, Vec::new())
    };

    let export = export_meeting_transcript(session_id, title, consent_mode, segments);
    let recordings_dir = audio.recordings_dir().to_path_buf();
    let export_sid = export.session_id.clone();
    let export_md = export.markdown.clone();
    let path = tokio::task::spawn_blocking(move || {
        persist_transcript_markdown(&recordings_dir, &export_sid, &export_md)
    })
    .await
    .map_err(|e| ("AUDIO_EXPORT_ERROR", format!("export task failed: {e}")))??;

    Ok(NshTranscriptExport {
        export,
        file_path: Some(path.to_string_lossy().to_string()),
    })
}

/// Builds a structured meeting minutes + Table action items + MemoryHub proposals JSON payload.
pub fn build_minutes(
    req: BuildMinutesRequest,
) -> Result<StructuredMeetingMinutesPayload, (&'static str, String)> {
    if req.enable_cross_meeting_voiceprint {
        return Err((
            "PERMISSION_DENIED",
            "enableCrossMeetingVoiceprint is hard-locked to false (PIPL compliance redline)"
                .to_string(),
        ));
    }
    let consent_mode = parse_consent_mode(req.consent_mode.as_deref())?;
    let session_id = req
        .session_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("cap-{}", uuid::Uuid::new_v4().simple()));
    let title = req
        .title
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Meeting Recording".to_string());
    let space_slug = req
        .space_slug
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "default".to_string());
    Ok(build_structured_minutes_payload(
        session_id,
        title,
        space_slug,
        consent_mode,
        &req.segments,
    ))
}

pub async fn spool_list(
    audio: Arc<AudioEngine>,
    server_id: String,
) -> Result<Vec<NshAudioSpoolItem>, String> {
    let entries = tokio::task::spawn_blocking(move || audio.spool().list(&server_id))
        .await
        .map_err(|e| format!("spool list task failed: {e}"))?
        .map_err(|e| e.to_string())?;
    Ok(entries
        .into_iter()
        .map(|e| NshAudioSpoolItem {
            id: e.id,
            server_id: e.server_id,
            title: e.title,
            meeting_id: e.meeting_id,
            created_at: e.created_at,
            size_bytes: e.size_bytes,
            status: "pending",
            error: None,
        })
        .collect())
}

pub async fn spool_delete(
    audio: Arc<AudioEngine>,
    server_id: String,
    id: String,
) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || audio.spool().delete(&server_id, &id))
        .await
        .map_err(|e| format!("spool delete task failed: {e}"))?
        .map_err(|e| e.to_string())
}

/// Retries uploading a spooled meeting recording to the server's built-in `/api/v1/meetings`
/// and `/api/v1/meetings/{id}/audio` endpoints, deleting the local spool entry ONLY after upload
/// succeeds. When the spool entry already records a `meeting_id` (or `target_meeting_id` is passed),
/// uploads directly to that existing meeting without creating a duplicate record.
pub async fn spool_retry(
    audio: Arc<AudioEngine>,
    state: Arc<IpcAppState>,
    server_id: String,
    id: String,
) -> Result<(), (&'static str, String)> {
    spool_retry_for_meeting(audio, state, server_id, id, None).await
}

/// Uploads a spooled meeting recording either to an explicit/recorded `meeting_id` or by creating
/// a fresh meeting record first when no `meeting_id` is attached.
pub async fn spool_retry_for_meeting(
    audio: Arc<AudioEngine>,
    state: Arc<IpcAppState>,
    server_id: String,
    id: String,
    target_meeting_id: Option<String>,
) -> Result<(), (&'static str, String)> {
    let server = {
        let guard = state.servers.read().await;
        guard
            .iter()
            .find(|s| s.id == server_id)
            .cloned()
            .ok_or_else(|| {
                (
                    "SERVER_NOT_FOUND",
                    format!("server '{server_id}' not found"),
                )
            })?
    };

    let audio_for_path = audio.clone();
    let sid_clone = server_id.clone();
    let id_clone = id.clone();
    let (entry, audio_path) = tokio::task::spawn_blocking(move || {
        audio_for_path
            .spool()
            .resolve_audio_path(&sid_clone, &id_clone)
    })
    .await
    .map_err(|e| ("UPLOAD_FAILED", format!("spool resolve join failed: {e}")))?
    .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;

    let bearer = lookup_server_bearer_async(&state.credentials, &server.id).await;
    let client = build_same_origin_http_client(
        &server.url,
        server.pinned_cert_spki_sha256.as_deref(),
        std::time::Duration::from_secs(120),
    )
    .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;

    let base = server.url.trim_end_matches('/');
    let existing_meeting_id = target_meeting_id
        .or_else(|| entry.meeting_id.clone())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let meeting_id = if let Some(mid) = existing_meeting_id {
        mid
    } else {
        let space_id = resolve_meeting_space_id(
            &client,
            base,
            &server.url,
            bearer.as_deref(),
            entry.space_slug.as_deref(),
        )
        .await?;

        let create_url = format!("{base}/api/v1/meetings");
        let create_resp = attach_server_auth_and_origin(
            client
                .post(&create_url)
                .header(reqwest::header::ACCEPT, "application/json")
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .json(&serde_json::json!({
                    "space_id": space_id,
                    "title": entry.title,
                })),
            &server.url,
            bearer.as_deref(),
            None,
            true,
        )
        .send()
        .await
        .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;

        if !is_same_server_origin(create_resp.url().as_str(), &server.url) {
            return Err((
                "ORIGIN_MISMATCH",
                "redirect escaped server origin".to_string(),
            ));
        }
        if create_resp.status().as_u16() == 404 {
            return Err((
                "PLUGIN_NOT_INSTALLED",
                "meetings plugin is disabled or unavailable on target server".to_string(),
            ));
        }
        if !create_resp.status().is_success() {
            return Err((
                "UPLOAD_FAILED",
                format!("HTTP {}", create_resp.status().as_u16()),
            ));
        }

        let created: serde_json::Value = create_resp
            .json()
            .await
            .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;
        created
            .get("meeting")
            .and_then(|m| m.get("id"))
            .or_else(|| created.get("id"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                (
                    "UPLOAD_FAILED",
                    "missing meeting id in server response".to_string(),
                )
            })?
            .to_string()
    };

    let bytes = tokio::fs::read(&audio_path).await.map_err(|e| {
        (
            "UPLOAD_FAILED",
            format!("failed to read spooled audio: {e}"),
        )
    })?;

    let encoded_mid: String = url::form_urlencoded::byte_serialize(meeting_id.as_bytes()).collect();
    let audio_url = format!("{base}/api/v1/meetings/{encoded_mid}/audio");

    let boundary = format!("----fdbaseMeetingAudio{}", uuid::Uuid::new_v4().simple());
    let safe_fname: String = entry
        .filename
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '"' | '\\') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let safe_mime: String = entry
        .mime_type
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let mime_header = if safe_mime.trim().is_empty() {
        "application/octet-stream"
    } else {
        safe_mime.trim()
    };

    let mut body = Vec::with_capacity(bytes.len() + 512);
    use std::io::Write as _;
    let _ = write!(
        &mut body,
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_fname}\"\r\nContent-Type: {mime_header}\r\n\r\n"
    );
    body.extend_from_slice(&bytes);
    let _ = write!(&mut body, "\r\n--{boundary}--\r\n");

    let content_type = format!("multipart/form-data; boundary={boundary}");
    let total_len = body.len();
    let upload_resp = attach_server_auth_and_origin(
        client
            .post(&audio_url)
            .header(reqwest::header::ACCEPT, "application/json")
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .header(reqwest::header::CONTENT_LENGTH, total_len)
            .body(body),
        &server.url,
        bearer.as_deref(),
        None,
        true,
    )
    .send()
    .await
    .map_err(|e| ("UPLOAD_FAILED", e.to_string()))?;

    if !is_same_server_origin(upload_resp.url().as_str(), &server.url) {
        return Err((
            "ORIGIN_MISMATCH",
            "audio upload redirect escaped server origin".to_string(),
        ));
    }
    if !upload_resp.status().is_success() {
        return Err((
            "UPLOAD_FAILED",
            format!("audio upload HTTP {}", upload_resp.status().as_u16()),
        ));
    }

    let _ = spool_delete(audio, server_id, id).await;
    Ok(())
}

async fn resolve_meeting_space_id(
    client: &reqwest::Client,
    base: &str,
    server_url: &str,
    bearer: Option<&str>,
    hint: Option<&str>,
) -> Result<String, (&'static str, String)> {
    if let Some(raw) = hint.map(str::trim).filter(|s| !s.is_empty())
        && uuid::Uuid::parse_str(raw).is_ok()
    {
        return Ok(raw.to_string());
    }
    let resp = attach_server_auth_and_origin(
        client
            .get(format!("{base}/api/v1/spaces"))
            .header(reqwest::header::ACCEPT, "application/json"),
        server_url,
        bearer,
        None,
        false,
    )
    .send()
    .await
    .map_err(|e| ("UPLOAD_FAILED", format!("failed to list spaces: {e}")))?;
    if !is_same_server_origin(resp.url().as_str(), server_url) {
        return Err((
            "ORIGIN_MISMATCH",
            "spaces redirect escaped server origin".to_string(),
        ));
    }
    if !resp.status().is_success() {
        return Err((
            "UPLOAD_FAILED",
            format!("spaces lookup HTTP {}", resp.status().as_u16()),
        ));
    }
    let val: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| ("UPLOAD_FAILED", format!("invalid spaces response: {e}")))?;
    let list = val
        .as_array()
        .or_else(|| val.get("spaces").and_then(|v| v.as_array()))
        .ok_or_else(|| {
            (
                "UPLOAD_FAILED",
                "spaces response is not an array".to_string(),
            )
        })?;
    let wanted = hint.map(str::trim).filter(|s| !s.is_empty());
    wanted
        .and_then(|w| {
            list.iter().find(|s| {
                s.get("id").and_then(|v| v.as_str()) == Some(w)
                    || s.get("slug")
                        .and_then(|v| v.as_str())
                        .is_some_and(|sl| sl.eq_ignore_ascii_case(w))
            })
        })
        .or_else(|| {
            list.iter()
                .find(|s| s.get("is_default").and_then(|v| v.as_bool()) == Some(true))
        })
        .or_else(|| list.first())
        .and_then(|s| s.get("id"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| {
            (
                "UPLOAD_FAILED",
                "unable to resolve target space_id".to_string(),
            )
        })
}

/// Returns the PIPL-compliant meeting recording notice in Chinese or English.
pub fn pipl_notice(locale: &str) -> &'static str {
    compliance_notice_text(locale)
}

#[cfg(test)]
mod tests {
    use super::*;
    use edge_audio::AudioChannelLayout;
    use tempfile::tempdir;

    #[test]
    fn normalize_device_kind_preserves_system_loopback_and_mic() {
        assert_eq!(normalize_device_kind("input"), "mic");
        assert_eq!(normalize_device_kind("mic"), "mic");
        assert_eq!(normalize_device_kind(""), "mic");
        assert_eq!(normalize_device_kind("system_loopback"), "system_loopback");
        assert_eq!(normalize_device_kind("SYSTEM_LOOPBACK"), "system_loopback");
        assert_eq!(normalize_device_kind("dual"), "dual");
    }

    #[tokio::test]
    async fn persist_stop_result_to_spool_saves_lists_and_deletes() {
        let dir = tempdir().expect("tempdir");
        let rec_dir = dir.path().join("recordings");
        let engine = AudioEngine::new(&rec_dir).expect("audio engine");

        let wav_path = rec_dir.join("cap-test-session.wav");
        let wav_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x04\x00\x00\x00\x01\x00\x02\x00";
        std::fs::write(&wav_path, wav_bytes).expect("write wav");

        let stop_res = StopCaptureResult {
            session_id: "cap-test-session".to_string(),
            wav_path: wav_path.to_string_lossy().to_string(),
            flac_path: None,
            channel_layout: AudioChannelLayout::DualTrackLr,
            consent_mode: RecordingConsentMode::ExplicitBanner,
            enable_cross_meeting_voiceprint: false,
            segments: Vec::new(),
            duration_ms: 4_200,
            size_bytes: wav_bytes.len() as u64,
            tcc_permission_suspected: false,
        };
        let meta = ActiveCaptureMeta {
            server_id: "local".to_string(),
            title: "Weekly Design Sync".to_string(),
            space_slug: Some("eng".to_string()),
            meeting_id: Some("33333333-3333-4333-8333-333333333333".to_string()),
            capture_mode: CaptureMode::SystemAndMic,
            consent_mode: RecordingConsentMode::ExplicitBanner,
        };

        let saved = persist_stop_result_to_spool(&engine, &stop_res, &meta)
            .await
            .expect("persist to spool")
            .expect("spooled entry");
        assert_eq!(saved.server_id, "local");
        assert_eq!(saved.title, "Weekly Design Sync");
        assert_eq!(
            saved.meeting_id.as_deref(),
            Some("33333333-3333-4333-8333-333333333333")
        );
        assert_eq!(saved.size_bytes, wav_bytes.len() as u64);
        assert!(!saved.enable_cross_meeting_voiceprint);

        let listed = spool_list(engine.clone(), "local".to_string())
            .await
            .expect("spool list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, saved.id);
        assert_eq!(listed[0].title, "Weekly Design Sync");
        assert_eq!(
            listed[0].meeting_id.as_deref(),
            Some("33333333-3333-4333-8333-333333333333")
        );
        assert_eq!(listed[0].size_bytes, wav_bytes.len() as u64);
        assert_eq!(listed[0].status, "pending");

        let deleted = spool_delete(engine.clone(), "local".to_string(), saved.id)
            .await
            .expect("spool delete");
        assert!(deleted);

        let after_del = spool_list(engine, "local".to_string())
            .await
            .expect("spool list after delete");
        assert!(after_del.is_empty());
    }

    #[tokio::test]
    async fn export_transcript_writes_sanitized_markdown_file_in_exports_dir() {
        let dir = tempdir().expect("tempdir");
        let rec_dir = dir.path().join("recordings");
        let engine = AudioEngine::new(&rec_dir).expect("audio engine");

        let res = export_transcript(
            &engine,
            ExportTranscriptRequest {
                session_id: Some("../../escape-session/01".to_string()),
                server_id: None,
                spool_id: None,
                title: Some("周会同步".to_string()),
                consent_mode: Some("explicit_banner".to_string()),
                segments: vec![TranscriptSegment {
                    segment_id: "seg-1".to_string(),
                    index: 0,
                    start_ms: 1_000,
                    end_ms: 6_000,
                    channel: "mic".to_string(),
                    speaker_label: Some("主持".to_string()),
                    text: "确认本周发布计划。".to_string(),
                    confidence: Some(0.95),
                }],
            },
        )
        .await
        .expect("export transcript");

        let file_path = res.file_path.expect("file path should be returned");
        let path = std::path::Path::new(&file_path);
        assert!(path.starts_with(rec_dir.join("exports")));
        assert!(path.is_file());
        let contents = std::fs::read_to_string(path).expect("read exported md");
        assert!(contents.contains("# 周会同步"));
        assert!(contents.contains("确认本周发布计划。"));
        assert!(!res.export.enable_cross_meeting_voiceprint);
    }
}
