//! `edge-audio`: Native desktop audio capture, macOS 14.2+ CoreAudio Process Tap (`cidre`),
//! Windows WASAPI Loopback (`wasapi`), resampling (`rubato`), pure-Rust VAD (`earshot`),
//! crash-recoverable WAV (`hound`) / lossless FLAC (`flacenc`), and real-time RMS level broadcast.
//!
//! **Strict isolation**: Only `fdbase-edge` depends on this crate. Headless `fdbase-node`
//! never pulls in `edge-audio` or any OS audio FFI libraries.

pub mod capture;
pub mod dsp;
pub mod meeting_detector;
pub mod minutes;
pub mod recorder;
pub mod spool;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{Mutex, broadcast};
use uuid::Uuid;

use crate::capture::{
    AudioDeviceInfo, CaptureMode, ChannelLayout, DEFAULT_PCM_RING_CAPACITY, MicCaptureStream,
    PcmRingBuffer, TapScope, list_audio_devices,
};
use crate::dsp::{
    AudioLevelFrame, DEFAULT_LEVEL_EMIT_INTERVAL_MS, DualTrackMixPipeline, LevelAggregator,
    TARGET_ASR_SAMPLE_RATE,
};
use crate::meeting_detector::{DetectedMeetingSession, detect_active_tencent_meeting_sessions};
use crate::recorder::{
    AudioSegmentChunk, CrashSafeWavWriter, DEFAULT_STREAMING_CHUNK_MAX_MS,
    DEFAULT_STREAMING_CHUNK_TARGET_MS, StreamingAudioChunker, chunk_wav_file_streaming,
    recover_unfinalized_wavs_in_dir, transcode_wav_to_flac_file,
};
use crate::spool::MeetingAudioSpool;

pub use crate::capture::ChannelLayout as AudioChannelLayout;

/// Audio recording consent mode aligned with FDBase `mod-meetings` hard validation.
/// `none` is intentionally unrepresentable: audio capture MUST always carry an explicit
/// compliance consent mode (`explicit_banner` | `announced_notice` | `local_private`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingConsentMode {
    #[default]
    ExplicitBanner,
    AnnouncedNotice,
    LocalPrivate,
}

impl RecordingConsentMode {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ExplicitBanner => "explicit_banner",
            Self::AnnouncedNotice => "announced_notice",
            Self::LocalPrivate => "local_private",
        }
    }
}

pub const COMPLIANCE_NOTICE_ZH: &str = "【会议纪要告知】本次会议将开启本地音频记录用于生成会议纪要与待办（不采集跨会议声纹），如有异议请随时告知停止。";
pub const COMPLIANCE_NOTICE_EN: &str = "[Meeting Notice] Local audio recording is enabled to generate meeting minutes and action items (cross-meeting voiceprint is disabled). Please let us know if you prefer not to be recorded.";

pub fn compliance_notice_text(locale: &str) -> &'static str {
    if locale.trim().to_ascii_lowercase().starts_with("zh") {
        COMPLIANCE_NOTICE_ZH
    } else {
        COMPLIANCE_NOTICE_EN
    }
}

#[derive(Debug, Error)]
pub enum AudioError {
    #[error("audio device error: {0}")]
    Device(String),

    #[error("audio capture error: {0}")]
    Capture(String),

    #[error("audio permission denied: {0}")]
    PermissionDenied(String),

    #[error("audio DSP error: {0}")]
    Dsp(String),

    #[error("audio encode/record error: {0}")]
    Encode(String),

    #[error("audio spool error: {0}")]
    Spool(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

pub type AudioResult<T> = Result<T, AudioError>;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartCaptureRequest {
    #[serde(default = "default_server_id")]
    pub server_id: String,
    #[serde(default = "default_title")]
    pub title: String,
    pub space_slug: Option<String>,
    pub device_name: Option<String>,
    #[serde(default = "default_mode")]
    pub capture_mode: CaptureMode,
    #[serde(default)]
    pub encode_flac: bool,
    /// Compliance consent mode (`explicit_banner` | `announced_notice` | `local_private`).
    /// `"none"` is strictly rejected by serde deserialization.
    #[serde(default)]
    pub consent_mode: RecordingConsentMode,
    /// PIPL biometric redline: MUST remain `false`; any `true` request is hard-rejected.
    #[serde(default)]
    pub enable_cross_meeting_voiceprint: bool,
    /// Optional macOS CoreAudio single-process Tap bundle ID filter (e.g. `"com.tencent.meeting"`).
    /// Falls back cleanly to full-system capture if the target process is inactive or unsupported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_process_bundle_id: Option<String>,
    /// Optional StreamingAudioChunker target duration (ms, defaults to 30s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_target_ms: Option<u64>,
    /// Optional StreamingAudioChunker maximum duration (ms, defaults to 60s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_max_ms: Option<u64>,
}

fn default_server_id() -> String {
    "default".to_string()
}

fn default_title() -> String {
    "Meeting Recording".to_string()
}

fn default_mode() -> CaptureMode {
    CaptureMode::Mic
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStatusSnapshot {
    pub active: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_mode: Option<CaptureMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_layout: Option<ChannelLayout>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tap_scope: Option<TapScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tap_fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consent_mode: Option<RecordingConsentMode>,
    pub enable_cross_meeting_voiceprint: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wav_path: Option<String>,
    pub tcc_permission_suspected: bool,
}

/// Real-time recording lifecycle event broadcast over `/v1/events` SSE (`audio_recording_state`)
/// so Electron Top Chrome and System Tray stay 100% synchronized across start/stop/fallback/TCC/quota.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioRecordingStateEvent {
    pub server_id: Option<String>,
    pub active: bool,
    #[serde(default)]
    pub paused: bool,
    pub recording_id: Option<String>,
    pub session_id: Option<String>,
    pub started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_mode: Option<CaptureMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_layout: Option<ChannelLayout>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tap_scope: Option<TapScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tap_fallback_reason: Option<String>,
    pub tcc_permission_suspected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopCaptureResult {
    pub session_id: String,
    pub wav_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flac_path: Option<String>,
    pub channel_layout: ChannelLayout,
    pub consent_mode: RecordingConsentMode,
    pub enable_cross_meeting_voiceprint: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<AudioSegmentChunk>,
    pub duration_ms: u64,
    pub size_bytes: u64,
    pub tcc_permission_suspected: bool,
}

/// Lifecycle state of an independent background audio sync / USB recorder import job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioSyncJobState {
    Queued,
    Syncing,
    Completed,
    Failed,
}

/// Status record for a background audio sync job (isolated from `live_capture` lock domain).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSyncJobStatus {
    pub job_id: String,
    pub source_kind: String,
    pub source_path: String,
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_slug: Option<String>,
    pub state: AudioSyncJobState,
    pub bytes_synced: u64,
    pub total_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub updated_at: String,
}

struct CaptureWorkerOutput {
    wav_path: PathBuf,
    duration_ms: u64,
    size_bytes: u64,
    tcc_permission_suspected: bool,
    quota_capped: bool,
    segments: Vec<AudioSegmentChunk>,
}

struct ActiveCaptureSession {
    server_id: String,
    session_id: String,
    started_at_ms: u64,
    capture_mode: CaptureMode,
    channel_layout: ChannelLayout,
    tap_scope: Option<TapScope>,
    tap_fallback_reason: Option<String>,
    consent_mode: RecordingConsentMode,
    wav_path: PathBuf,
    encode_flac: bool,
    paused: Arc<AtomicBool>,
    tcc_suspected: Arc<AtomicBool>,
    mic_stream: MicCaptureStream,
    #[cfg(target_os = "macos")]
    macos_tap: Option<crate::capture::macos_process_tap::MacosSystemTapStream>,
    #[cfg(target_os = "windows")]
    wasapi_loopback: Option<crate::capture::windows_wasapi_loopback::WasapiLoopbackStream>,
    worker: tokio::task::JoinHandle<AudioResult<CaptureWorkerOutput>>,
}

/// High-level desktop audio engine managing two independent concurrency domains:
/// 1. `live_capture`: real-time dual-track desktop meeting recording + RMS/VAD broadcast
///    + live `StreamingAudioChunker` FLAC segmentation
/// 2. `sync_jobs` + `spool`: background recording upload & USB voice-recorder import jobs
///
/// The two locks are strictly decoupled so active meeting capture never blocks background
/// audio spooling or USB recorder sync jobs (and vice versa).
pub struct AudioEngine {
    recordings_dir: PathBuf,
    spool: Arc<MeetingAudioSpool>,
    excluded_root_pid: Option<u32>,
    recovered_on_startup: AtomicUsize,
    level_tx: broadcast::Sender<AudioLevelFrame>,
    segment_tx: broadcast::Sender<AudioSegmentChunk>,
    state_tx: broadcast::Sender<AudioRecordingStateEvent>,
    live_capture: Mutex<Option<ActiveCaptureSession>>,
    sync_jobs: Mutex<HashMap<String, AudioSyncJobStatus>>,
}

impl AudioEngine {
    pub fn new(recordings_dir: impl Into<PathBuf>) -> AudioResult<Arc<Self>> {
        Self::new_with_options(recordings_dir, None, None)
    }

    pub fn new_with_options(
        recordings_dir: impl Into<PathBuf>,
        max_recording_bytes: Option<u64>,
        excluded_root_pid: Option<u32>,
    ) -> AudioResult<Arc<Self>> {
        let recordings_dir = recordings_dir.into();
        crate::spool::ensure_private_dir(&recordings_dir)?;
        let repaired = recover_unfinalized_wavs_in_dir(&recordings_dir);
        if repaired > 0 {
            tracing::info!(
                repaired,
                dir = %recordings_dir.display(),
                "recovered unfinalized crash-interrupted WAV recording(s) on startup"
            );
        }
        let spool = Arc::new(MeetingAudioSpool::open(
            recordings_dir.join("spool"),
            max_recording_bytes,
        )?);
        let _ = spool.enforce_live_recordings_budget(&recordings_dir, 0, None);
        let (level_tx, _) = broadcast::channel(128);
        let (segment_tx, _) = broadcast::channel(64);
        let (state_tx, _) = broadcast::channel(64);
        Ok(Arc::new(Self {
            recordings_dir,
            spool,
            excluded_root_pid,
            recovered_on_startup: AtomicUsize::new(repaired),
            level_tx,
            segment_tx,
            state_tx,
            live_capture: Mutex::new(None),
            sync_jobs: Mutex::new(HashMap::new()),
        }))
    }

    /// Number of unfinalized `.wav` files repaired during `AudioEngine::new` startup scan.
    pub fn recovered_on_startup_count(&self) -> usize {
        self.recovered_on_startup.load(Ordering::Relaxed)
    }

    /// Root directory where live recordings, chunks, spool, and transcript exports are stored.
    pub fn recordings_dir(&self) -> &std::path::Path {
        &self.recordings_dir
    }

    /// Optional root PID excluded from system loopback capture (prevents self-capture feedback).
    pub fn excluded_root_pid(&self) -> Option<u32> {
        self.excluded_root_pid
    }

    pub fn subscribe_levels(&self) -> broadcast::Receiver<AudioLevelFrame> {
        self.level_tx.subscribe()
    }

    pub fn subscribe_segments(&self) -> broadcast::Receiver<AudioSegmentChunk> {
        self.segment_tx.subscribe()
    }

    pub fn subscribe_recording_state(&self) -> broadcast::Receiver<AudioRecordingStateEvent> {
        self.state_tx.subscribe()
    }

    pub fn list_devices(&self) -> AudioResult<Vec<AudioDeviceInfo>> {
        list_audio_devices()
    }

    /// Read-only detection of active Tencent Meeting audio sessions (NEVER auto-starts capture).
    pub fn detect_meeting_sessions(&self) -> AudioResult<Vec<DetectedMeetingSession>> {
        detect_active_tencent_meeting_sessions()
    }

    /// Streams an existing spooled WAV recording through `StreamingAudioChunker` into `< 5 MiB`
    /// FLAC segments without buffering the entire file in memory.
    pub fn chunk_spooled_recording(
        &self,
        server_id: &str,
        id: &str,
        target_ms: Option<u64>,
        max_ms: Option<u64>,
    ) -> AudioResult<Vec<AudioSegmentChunk>> {
        let out_dir = self.recordings_dir.join("chunks").join(id);
        self.chunk_spooled_recording_into_dir(server_id, id, &out_dir, target_ms, max_ms)
    }

    pub fn chunk_spooled_recording_into_dir(
        &self,
        server_id: &str,
        id: &str,
        out_dir: &std::path::Path,
        target_ms: Option<u64>,
        max_ms: Option<u64>,
    ) -> AudioResult<Vec<AudioSegmentChunk>> {
        let (entry, audio_path) = self.spool.resolve_audio_path(server_id, id)?;
        let target = target_ms.unwrap_or(DEFAULT_STREAMING_CHUNK_TARGET_MS);
        let max = max_ms.unwrap_or(DEFAULT_STREAMING_CHUNK_MAX_MS).max(target);
        chunk_wav_file_streaming(&audio_path, out_dir, &entry.id, target, max)
    }

    pub fn spool(&self) -> &MeetingAudioSpool {
        &self.spool
    }

    /// Registers a background audio sync job (e.g. spool flush or USB recorder import)
    /// without ever contending with `live_capture`.
    pub async fn start_sync_job(
        &self,
        source_kind: impl Into<String>,
        source_path: impl Into<String>,
        server_id: impl Into<String>,
        space_slug: Option<String>,
        total_bytes: u64,
    ) -> AudioSyncJobStatus {
        let job = AudioSyncJobStatus {
            job_id: format!("sync-{}", Uuid::new_v4().simple()),
            source_kind: source_kind.into(),
            source_path: source_path.into(),
            server_id: server_id.into(),
            space_slug,
            state: AudioSyncJobState::Queued,
            bytes_synced: 0,
            total_bytes,
            error: None,
            updated_at: Utc::now().to_rfc3339(),
        };
        self.sync_jobs
            .lock()
            .await
            .insert(job.job_id.clone(), job.clone());
        job
    }

    pub async fn update_sync_job(
        &self,
        job_id: &str,
        state: AudioSyncJobState,
        bytes_synced: u64,
        error: Option<String>,
    ) -> Option<AudioSyncJobStatus> {
        let mut jobs = self.sync_jobs.lock().await;
        let entry = jobs.get_mut(job_id)?;
        entry.state = state;
        entry.bytes_synced = bytes_synced.min(entry.total_bytes.max(bytes_synced));
        entry.error = error;
        entry.updated_at = Utc::now().to_rfc3339();
        Some(entry.clone())
    }

    pub async fn list_sync_jobs(&self) -> Vec<AudioSyncJobStatus> {
        let jobs = self.sync_jobs.lock().await;
        let mut out: Vec<AudioSyncJobStatus> = jobs.values().cloned().collect();
        out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        out
    }

    pub async fn status(&self) -> CaptureStatusSnapshot {
        let guard = self.live_capture.lock().await;
        match guard.as_ref() {
            Some(sess) => CaptureStatusSnapshot {
                active: true,
                paused: sess.paused.load(Ordering::Relaxed),
                server_id: Some(sess.server_id.clone()),
                session_id: Some(sess.session_id.clone()),
                started_at_ms: Some(sess.started_at_ms),
                capture_mode: Some(sess.capture_mode),
                channel_layout: Some(sess.channel_layout),
                tap_scope: sess.tap_scope,
                tap_fallback_reason: sess.tap_fallback_reason.clone(),
                consent_mode: Some(sess.consent_mode),
                enable_cross_meeting_voiceprint: false,
                wav_path: Some(sess.wav_path.to_string_lossy().to_string()),
                tcc_permission_suspected: sess.tcc_suspected.load(Ordering::Relaxed),
            },
            None => CaptureStatusSnapshot {
                active: false,
                paused: false,
                server_id: None,
                session_id: None,
                started_at_ms: None,
                capture_mode: None,
                channel_layout: None,
                tap_scope: None,
                tap_fallback_reason: None,
                consent_mode: None,
                enable_cross_meeting_voiceprint: false,
                wav_path: None,
                tcc_permission_suspected: false,
            },
        }
    }

    pub async fn start_capture(
        &self,
        req: StartCaptureRequest,
    ) -> AudioResult<CaptureStatusSnapshot> {
        if req.enable_cross_meeting_voiceprint {
            return Err(AudioError::PermissionDenied(
                "enable_cross_meeting_voiceprint is hard-locked to false (PIPL compliance redline)"
                    .to_string(),
            ));
        }

        let mut guard = self.live_capture.lock().await;
        if guard.is_some() {
            return Err(AudioError::Capture(
                "an audio capture session is already running".to_string(),
            ));
        }

        let session_id = format!("cap-{}", Uuid::new_v4().simple());
        let server_id = req.server_id.trim().to_string();
        let started_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let max_recording_bytes = self.spool.max_recording_bytes();
        {
            let spool_gc = self.spool.clone();
            let rec_dir_gc = self.recordings_dir.clone();
            let sid_gc = session_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = spool_gc.enforce_live_recordings_budget(&rec_dir_gc, 0, Some(&sid_gc));
            })
            .await;
        }
        let wav_path = self.recordings_dir.join(format!("{session_id}.wav"));

        let (mic_producer, mic_consumer) = PcmRingBuffer::split(DEFAULT_PCM_RING_CAPACITY);
        let mic_stream = MicCaptureStream::start_ringbuf(req.device_name.clone(), mic_producer)?;
        let src_rate = mic_stream.sample_rate;
        let src_channels = mic_stream.channels as usize;

        #[cfg(target_os = "macos")]
        let (macos_tap, tap_scope, tap_fallback_reason, system_consumer, sys_rate, sys_channels) =
            if req.capture_mode == CaptureMode::SystemAndMic {
                let (sys_prod, sys_cons) = PcmRingBuffer::split(DEFAULT_PCM_RING_CAPACITY);
                let exclude_pids: Vec<u32> = self.excluded_root_pid.into_iter().collect();
                match crate::capture::macos_process_tap::MacosSystemTapStream::start_ringbuf_targeted_excluding(
                    sys_prod,
                    req.target_process_bundle_id.as_deref(),
                    &exclude_pids,
                ) {
                    Ok(tap) => {
                        let sr = tap.sample_rate;
                        let ch = tap.channels as usize;
                        let scope = tap.tap_scope;
                        (Some(tap), Some(scope), None, Some(sys_cons), Some(sr), ch)
                    }
                    Err(err) => {
                        tracing::warn!(%err, "macOS CoreAudio Process Tap unavailable; falling back to mono mic");
                        (
                            None,
                            None,
                            Some("tap_unavailable".to_string()),
                            None,
                            None,
                            1,
                        )
                    }
                }
            } else {
                (None, None, None, None, None, 1)
            };

        #[cfg(target_os = "windows")]
        let (
            wasapi_loopback,
            tap_scope,
            tap_fallback_reason,
            system_consumer,
            sys_rate,
            sys_channels,
        ) = if req.capture_mode == CaptureMode::SystemAndMic {
            let target_pid = req.target_process_bundle_id.as_deref().and_then(|raw| {
                raw.strip_prefix("pid:")
                    .unwrap_or(raw)
                    .trim()
                    .parse::<u32>()
                    .ok()
                    .or_else(|| {
                        detect_active_tencent_meeting_sessions()
                            .ok()
                            .and_then(|list| {
                                list.into_iter()
                                    .find(|s| {
                                        s.app_id.eq_ignore_ascii_case(raw)
                                            || s.bundle_or_exe.eq_ignore_ascii_case(raw)
                                    })
                                    .map(|s| s.process_id)
                            })
                    })
            });
            let exclude_pid = self.excluded_root_pid.or_else(|| Some(std::process::id()));
            let (lb_prod, lb_cons) = PcmRingBuffer::split(DEFAULT_PCM_RING_CAPACITY);
            match crate::capture::windows_wasapi_loopback::WasapiLoopbackStream::start_ringbuf_targeted(
                lb_prod,
                target_pid,
                exclude_pid,
            ) {
                Ok(s) => {
                    let sr = s.sample_rate;
                    let ch = s.channels as usize;
                    let scope = s.tap_scope;
                    (Some(s), Some(scope), None, Some(lb_cons), Some(sr), ch)
                }
                Err(err) => {
                    tracing::warn!(%err, "Windows WASAPI Loopback unavailable; falling back to mono mic");
                    (
                        None,
                        None,
                        Some("tap_unavailable".to_string()),
                        None,
                        None,
                        1,
                    )
                }
            }
        } else {
            (None, None, None, None, None, 1)
        };

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let (tap_scope, tap_fallback_reason, system_consumer, sys_rate, sys_channels): (
            Option<TapScope>,
            Option<String>,
            Option<crate::capture::PcmRingConsumer>,
            Option<u32>,
            usize,
        ) = (
            None,
            (req.capture_mode == CaptureMode::SystemAndMic).then(|| "linux_mono".to_string()),
            None,
            None,
            1,
        );

        let mut pipeline =
            DualTrackMixPipeline::new(src_rate, src_channels, sys_rate, sys_channels, 2_500)?;
        let channel_layout = pipeline.channel_layout();
        let mut wav_writer = CrashSafeWavWriter::create(
            &wav_path,
            TARGET_ASR_SAMPLE_RATE,
            channel_layout.channels(),
        )?;
        let chunk_target_ms = req
            .chunk_target_ms
            .unwrap_or(DEFAULT_STREAMING_CHUNK_TARGET_MS);
        let chunk_max_ms = req
            .chunk_max_ms
            .unwrap_or(DEFAULT_STREAMING_CHUNK_MAX_MS)
            .max(chunk_target_ms);
        let mut chunker = StreamingAudioChunker::new(
            self.recordings_dir.join("chunks").join(&session_id),
            &session_id,
            TARGET_ASR_SAMPLE_RATE,
            channel_layout,
            chunk_target_ms,
            chunk_max_ms,
        )?
        .with_server_id(Some(server_id.clone()));
        let mut level_agg =
            LevelAggregator::new(Duration::from_millis(DEFAULT_LEVEL_EMIT_INTERVAL_MS));
        let level_tx = self.level_tx.clone();
        let segment_tx = self.segment_tx.clone();
        let state_tx_worker = self.state_tx.clone();
        let sid_worker = session_id.clone();
        let srv_worker = server_id.clone();
        let mode_worker = req.capture_mode;
        let scope_worker = tap_scope;
        let fallback_worker = tap_fallback_reason.clone();
        let paused = Arc::new(AtomicBool::new(false));
        let paused_worker = paused.clone();
        let tcc_suspected = Arc::new(AtomicBool::new(false));
        let tcc_worker = tcc_suspected.clone();

        let worker = tokio::spawn(async move {
            let mic_pop_cap = (4096 / src_channels.max(1)).max(1) * src_channels.max(1);
            let sys_pop_cap =
                (DEFAULT_PCM_RING_CAPACITY / sys_channels.max(1)).max(1) * sys_channels.max(1);
            let mut raw_buf = Vec::with_capacity(mic_pop_cap);
            let mut sys_buf = Vec::with_capacity(8192);
            let mut wav_bytes_estimated: u64 = wav_writer.estimated_bytes_written();
            let chunk_bytes_written = Arc::new(std::sync::atomic::AtomicU64::new(0));
            let chunk_bytes_bg = chunk_bytes_written.clone();
            let mut quota_capped = false;
            let mut prev_tcc = false;

            // Offload blocking WAV writes and StreamingAudioChunker FLAC encoding onto a
            // dedicated blocking thread so the Tokio capture drain loop never stalls.
            let (io_tx, mut io_rx) = tokio::sync::mpsc::channel::<(Vec<i16>, bool)>(64);
            let seg_tx_bg = segment_tx.clone();
            let io_handle = tokio::task::spawn_blocking(
                move || -> AudioResult<(PathBuf, u64, u64, Vec<AudioSegmentChunk>)> {
                    let mut emitted_segments: usize = 0;
                    while let Some((pcm, speech)) = io_rx.blocking_recv() {
                        wav_writer.write_i16_samples(&pcm)?;
                        if let Some(segment) = chunker.push_interleaved_i16(&pcm, speech)? {
                            chunk_bytes_bg.fetch_add(segment.size_bytes, Ordering::Relaxed);
                            let _ = seg_tx_bg.send(segment);
                            emitted_segments += 1;
                        }
                    }
                    let (final_path, dur_ms, size) = wav_writer.finalize()?;
                    let segments = chunker.finish()?;
                    for new_seg in segments.iter().skip(emitted_segments) {
                        let _ = seg_tx_bg.send(new_seg.clone());
                    }
                    Ok((final_path, dur_ms, size, segments))
                },
            );

            while mic_consumer
                .wait_and_pop_frames(&mut raw_buf, mic_pop_cap, src_channels)
                .await
            {
                // Drain ALL currently buffered system loopback frames on every wakeup so a higher
                // system sample-rate/channel count (e.g. 48kHz 2ch WASAPI vs 16kHz/48kHz 1ch mic)
                // NEVER overflows the 131,072-sample ring buffer.
                let sys_slice = if let Some(ref sys_cons) = system_consumer {
                    if sys_cons.pop_frames_into(&mut sys_buf, sys_pop_cap, sys_channels) > 0 {
                        Some(sys_buf.as_slice())
                    } else {
                        None
                    }
                } else {
                    None
                };

                if quota_capped || paused_worker.load(Ordering::Relaxed) {
                    continue;
                }

                let frame = pipeline.process_chunk(&raw_buf, sys_slice)?;
                tcc_worker.store(frame.tcc_permission_suspected, Ordering::Relaxed);
                if frame.tcc_permission_suspected && !prev_tcc {
                    prev_tcc = true;
                    let _ = state_tx_worker.send(AudioRecordingStateEvent {
                        server_id: Some(srv_worker.clone()),
                        active: true,
                        paused: false,
                        recording_id: Some(sid_worker.clone()),
                        session_id: Some(sid_worker.clone()),
                        started_at_ms: Some(started_at_ms),
                        capture_mode: Some(mode_worker),
                        channel_layout: Some(channel_layout),
                        tap_scope: scope_worker,
                        tap_fallback_reason: fallback_worker.clone(),
                        tcc_permission_suspected: true,
                        error: None,
                    });
                }
                if !frame.pcm_i16.is_empty() {
                    let added_wav_bytes = (frame.pcm_i16.len() as u64).saturating_mul(2);
                    if wav_bytes_estimated
                        .saturating_add(chunk_bytes_written.load(Ordering::Relaxed))
                        .saturating_add(added_wav_bytes)
                        > max_recording_bytes
                    {
                        quota_capped = true;
                        let _ = state_tx_worker.send(AudioRecordingStateEvent {
                            server_id: Some(srv_worker.clone()),
                            active: true,
                            paused: false,
                            recording_id: Some(sid_worker.clone()),
                            session_id: Some(sid_worker.clone()),
                            started_at_ms: Some(started_at_ms),
                            capture_mode: Some(mode_worker),
                            channel_layout: Some(channel_layout),
                            tap_scope: scope_worker,
                            tap_fallback_reason: fallback_worker.clone(),
                            tcc_permission_suspected: frame.tcc_permission_suspected,
                            error: Some(format!(
                                "per-session audio spool quota ({max_recording_bytes} bytes) reached"
                            )),
                        });
                        continue;
                    }
                    wav_bytes_estimated = wav_bytes_estimated.saturating_add(added_wav_bytes);
                    let _ = io_tx.send((frame.pcm_i16, frame.speech_detected)).await;
                }

                // Aggregate RMS/peak/VAD frames to ~20 Hz (50ms) before broadcasting over IPC SSE.
                if let Some(agg) = level_agg.observe(
                    &frame.meter_samples,
                    frame.speech_detected,
                    frame.consecutive_silent_ms,
                    frame.tcc_permission_suspected,
                    Instant::now(),
                ) {
                    let ts = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    let _ = level_tx.send(AudioLevelFrame {
                        server_id: Some(srv_worker.clone()),
                        session_id: sid_worker.clone(),
                        rms_linear: agg.rms_linear,
                        rms_dbfs: agg.rms_dbfs,
                        peak_linear: agg.peak_linear,
                        speech_detected: agg.speech_detected,
                        consecutive_silent_ms: agg.consecutive_silent_ms,
                        tcc_permission_suspected: agg.tcc_permission_suspected,
                        timestamp_ms: ts,
                    });
                }
            }

            // Drain any remaining system loopback frames + <80ms jitter buffer tail before finalizing WAV.
            if !quota_capped {
                if let Some(ref sys_cons) = system_consumer
                    && sys_cons.pop_frames_into(&mut sys_buf, sys_pop_cap, sys_channels) > 0
                {
                    let _ = pipeline.process_chunk(&[], Some(sys_buf.as_slice()));
                }
                let tail = pipeline.flush_remaining();
                if !tail.pcm_i16.is_empty()
                    && wav_bytes_estimated
                        .saturating_add(chunk_bytes_written.load(Ordering::Relaxed))
                        .saturating_add((tail.pcm_i16.len() as u64) * 2)
                        <= max_recording_bytes
                {
                    let _ = io_tx.send((tail.pcm_i16, false)).await;
                }
            }

            drop(io_tx);
            let tcc_flag = pipeline.is_tcc_suspected();
            tcc_worker.store(tcc_flag, Ordering::Relaxed);
            let (final_path, dur_ms, size, segments) = io_handle
                .await
                .map_err(|e| AudioError::Encode(format!("audio writer task panicked: {e}")))??;
            Ok(CaptureWorkerOutput {
                wav_path: final_path,
                duration_ms: dur_ms,
                size_bytes: size,
                tcc_permission_suspected: tcc_flag,
                quota_capped,
                segments,
            })
        });

        let snap = CaptureStatusSnapshot {
            active: true,
            paused: false,
            server_id: Some(server_id.clone()),
            session_id: Some(session_id.clone()),
            started_at_ms: Some(started_at_ms),
            capture_mode: Some(req.capture_mode),
            channel_layout: Some(channel_layout),
            tap_scope,
            tap_fallback_reason: tap_fallback_reason.clone(),
            consent_mode: Some(req.consent_mode),
            enable_cross_meeting_voiceprint: false,
            wav_path: Some(wav_path.to_string_lossy().to_string()),
            tcc_permission_suspected: false,
        };

        let _ = self.state_tx.send(AudioRecordingStateEvent {
            server_id: Some(server_id.clone()),
            active: true,
            paused: false,
            recording_id: Some(session_id.clone()),
            session_id: Some(session_id.clone()),
            started_at_ms: Some(started_at_ms),
            capture_mode: Some(req.capture_mode),
            channel_layout: Some(channel_layout),
            tap_scope,
            tap_fallback_reason: tap_fallback_reason.clone(),
            tcc_permission_suspected: false,
            error: None,
        });

        *guard = Some(ActiveCaptureSession {
            server_id,
            session_id,
            started_at_ms,
            capture_mode: req.capture_mode,
            channel_layout,
            tap_scope,
            tap_fallback_reason,
            consent_mode: req.consent_mode,
            wav_path,
            encode_flac: req.encode_flac,
            paused,
            tcc_suspected,
            mic_stream,
            #[cfg(target_os = "macos")]
            macos_tap,
            #[cfg(target_os = "windows")]
            wasapi_loopback,
            worker,
        });

        Ok(snap)
    }

    /// Pauses the active recording session without closing the audio stream or finalizing WAV.
    pub async fn pause_capture(&self) -> AudioResult<CaptureStatusSnapshot> {
        self.set_capture_paused(true).await
    }

    /// Resumes a paused recording session.
    pub async fn resume_capture(&self) -> AudioResult<CaptureStatusSnapshot> {
        self.set_capture_paused(false).await
    }

    async fn set_capture_paused(&self, paused: bool) -> AudioResult<CaptureStatusSnapshot> {
        let guard = self.live_capture.lock().await;
        let Some(sess) = guard.as_ref() else {
            return Err(AudioError::Capture(
                "no active audio capture session".to_string(),
            ));
        };
        sess.paused.store(paused, Ordering::Relaxed);
        let snap = CaptureStatusSnapshot {
            active: true,
            paused,
            server_id: Some(sess.server_id.clone()),
            session_id: Some(sess.session_id.clone()),
            started_at_ms: Some(sess.started_at_ms),
            capture_mode: Some(sess.capture_mode),
            channel_layout: Some(sess.channel_layout),
            tap_scope: sess.tap_scope,
            tap_fallback_reason: sess.tap_fallback_reason.clone(),
            consent_mode: Some(sess.consent_mode),
            enable_cross_meeting_voiceprint: false,
            wav_path: Some(sess.wav_path.to_string_lossy().to_string()),
            tcc_permission_suspected: sess.tcc_suspected.load(Ordering::Relaxed),
        };
        let _ = self.state_tx.send(AudioRecordingStateEvent {
            server_id: Some(sess.server_id.clone()),
            active: true,
            paused,
            recording_id: Some(sess.session_id.clone()),
            session_id: Some(sess.session_id.clone()),
            started_at_ms: Some(sess.started_at_ms),
            capture_mode: Some(sess.capture_mode),
            channel_layout: Some(sess.channel_layout),
            tap_scope: sess.tap_scope,
            tap_fallback_reason: sess.tap_fallback_reason.clone(),
            tcc_permission_suspected: sess.tcc_suspected.load(Ordering::Relaxed),
            error: None,
        });
        Ok(snap)
    }

    pub async fn stop_capture(&self) -> AudioResult<StopCaptureResult> {
        self.stop_capture_inner(false).await
    }

    /// Fast shutdown path finalizing RIFF/WAV headers and streaming FLAC chunks immediately
    /// without blocking the sidecar's shutdown grace window on optional whole-file FLAC re-encoding.
    pub async fn stop_capture_for_shutdown(&self) -> AudioResult<StopCaptureResult> {
        self.stop_capture_inner(true).await
    }

    async fn stop_capture_inner(&self, fast_shutdown: bool) -> AudioResult<StopCaptureResult> {
        let mut session =
            self.live_capture.lock().await.take().ok_or_else(|| {
                AudioError::Capture("no active audio capture session".to_string())
            })?;

        session.mic_stream.stop();
        drop(session.mic_stream);
        #[cfg(target_os = "macos")]
        if let Some(mut tap) = session.macos_tap.take() {
            tap.stop();
        }
        #[cfg(target_os = "windows")]
        drop(session.wasapi_loopback);

        let worker_res = session
            .worker
            .await
            .map_err(|e| AudioError::Capture(format!("audio worker join error: {e}")))?;

        let CaptureWorkerOutput {
            wav_path,
            duration_ms,
            size_bytes,
            tcc_permission_suspected,
            quota_capped,
            segments,
        } = match worker_res {
            Ok(out) => out,
            Err(err) => {
                let _ = self.state_tx.send(AudioRecordingStateEvent {
                    server_id: Some(session.server_id.clone()),
                    active: false,
                    paused: false,
                    recording_id: Some(session.session_id.clone()),
                    session_id: Some(session.session_id.clone()),
                    started_at_ms: Some(session.started_at_ms),
                    capture_mode: Some(session.capture_mode),
                    channel_layout: Some(session.channel_layout),
                    tap_scope: session.tap_scope,
                    tap_fallback_reason: session.tap_fallback_reason.clone(),
                    tcc_permission_suspected: session.tcc_suspected.load(Ordering::Relaxed),
                    error: Some(err.to_string()),
                });
                return Err(err);
            }
        };

        if quota_capped {
            tracing::warn!(
                session_id = %session.session_id,
                size_bytes,
                "audio capture session finalized after reaching per-session spool quota"
            );
        }

        let flac_path = if !fast_shutdown && session.encode_flac && size_bytes > 44 {
            let fp = wav_path.with_extension("flac");
            let wav_src = wav_path.clone();
            let flac_dst = fp.clone();
            tokio::task::spawn_blocking(move || transcode_wav_to_flac_file(&wav_src, &flac_dst))
                .await
                .map_err(|e| AudioError::Encode(format!("FLAC transcode task panicked: {e}")))??;
            Some(fp.to_string_lossy().to_string())
        } else {
            None
        };

        // Enforce 1 GiB global retention GC across `recordings_dir` + `spool/` keeping the newly stopped session protected.
        {
            let spool_gc = self.spool.clone();
            let rec_dir_gc = self.recordings_dir.clone();
            let sid_gc = session.session_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = spool_gc.enforce_live_recordings_budget(&rec_dir_gc, 0, Some(&sid_gc));
            })
            .await;
        }

        let _ = self.state_tx.send(AudioRecordingStateEvent {
            server_id: Some(session.server_id.clone()),
            active: false,
            paused: false,
            recording_id: Some(session.session_id.clone()),
            session_id: Some(session.session_id.clone()),
            started_at_ms: Some(session.started_at_ms),
            capture_mode: Some(session.capture_mode),
            channel_layout: Some(session.channel_layout),
            tap_scope: session.tap_scope,
            tap_fallback_reason: session.tap_fallback_reason.clone(),
            tcc_permission_suspected,
            error: None,
        });

        Ok(StopCaptureResult {
            session_id: session.session_id,
            wav_path: wav_path.to_string_lossy().to_string(),
            flac_path,
            channel_layout: session.channel_layout,
            consent_mode: session.consent_mode,
            enable_cross_meeting_voiceprint: false,
            segments,
            duration_ms,
            size_bytes,
            tcc_permission_suspected,
        })
    }
}
