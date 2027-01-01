//! Offline transcript Markdown export & structured minutes payload builders for `fdbase-nshm`.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use edge_audio::minutes::{
    MeetingTranscriptExport, StructuredMeetingMinutesPayload, TranscriptSegment,
    build_structured_minutes_payload, export_meeting_transcript, segments_from_audio_chunks,
};
use edge_audio::{AudioEngine, RecordingConsentMode};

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

/// Detects active Tencent Meeting audio sessions (read-only; NEVER auto-starts recording).
pub async fn detect_meeting_sessions_payload(
    audio: Arc<AudioEngine>,
) -> Result<serde_json::Value, (String, String)> {
    let sessions = tokio::task::spawn_blocking(move || audio.detect_meeting_sessions())
        .await
        .map_err(|e| ("AUDIO_UNAVAILABLE".to_string(), e.to_string()))?
        .map_err(|e| ("AUDIO_UNAVAILABLE".to_string(), e.to_string()))?;
    Ok(serde_json::json!({
        "sessions": sessions,
        "autoRecordStarted": false,
    }))
}
