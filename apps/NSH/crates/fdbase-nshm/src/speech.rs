//! Native macOS on-device speech dictation JSONL supervisor (`fdbase-speech-macos`).
//!
//! Spawns and supervises the lightweight Swift helper process (`SpeechAnalyzer` on macOS 26+,
//! `SFSpeechRecognizer` fallback on older macOS) over stdin/stdout JSONL, completely decoupled
//! from `edge-audio` meeting recording and offline audio spooling.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, broadcast};

use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing};

/// Command sent to `fdbase-speech-macos` over stdin JSONL.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SpeechCommand {
    pub cmd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
}

/// Event emitted by `fdbase-speech-macos` over stdout JSONL.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SpeechHelperEvent {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub generation: Option<u64>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub progress: Option<f64>,
    #[serde(default)]
    pub rms: Option<f64>,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub available: Option<bool>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

/// Input payload for starting on-device speech dictation.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStartInput {
    pub locale: Option<String>,
}

/// Status snapshot returned to NSH UI (`speechDictationStatus`, `speechDictationStart/Stop/Cancel`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStatusSnapshot {
    pub available: bool,
    pub active: bool,
    pub generation: u64,
    pub backend: String,
    pub locale: Option<String>,
    pub transcript: String,
    pub helper_path: Option<String>,
}

struct HelperProcess {
    child: Child,
    stdin: ChildStdin,
}

struct SpeechSessionState {
    active: bool,
    active_generation: u64,
    backend: String,
    locale: Option<String>,
    latest_transcript: String,
    helper: Option<HelperProcess>,
}

/// Supervises the macOS speech dictation helper child process and forwards JSONL events
/// into the unified `EdgeEvent` broadcast bus with strict monotonic generation gating.
pub struct SpeechSupervisor {
    resources_dir: Option<PathBuf>,
    events_tx: broadcast::Sender<EdgeEvent>,
    event_replay: Arc<EdgeEventReplayRing>,
    generation_seq: Arc<AtomicU64>,
    inner: Arc<Mutex<SpeechSessionState>>,
}

impl SpeechSupervisor {
    pub fn new(
        resources_dir: Option<PathBuf>,
        events_tx: broadcast::Sender<EdgeEvent>,
        event_replay: Arc<EdgeEventReplayRing>,
    ) -> Self {
        Self {
            resources_dir,
            events_tx,
            event_replay,
            generation_seq: Arc::new(AtomicU64::new(0)),
            inner: Arc::new(Mutex::new(SpeechSessionState {
                active: false,
                active_generation: 0,
                backend: default_backend_label().to_string(),
                locale: None,
                latest_transcript: String::new(),
                helper: None,
            })),
        }
    }

    /// Resolves the speech helper executable path (env override > bundled resources > dev build).
    pub fn resolve_helper_binary(&self) -> Option<PathBuf> {
        if let Ok(raw) = std::env::var("FDBASE_SPEECH_HELPER_BIN") {
            let candidate = PathBuf::from(raw.trim());
            if !candidate.as_os_str().is_empty() && candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Some(ref res_dir) = self.resources_dir {
            for rel in [
                "fdbase-speech-macos",
                "bin/fdbase-speech-macos",
                "speech-macos/fdbase-speech-macos",
            ] {
                let candidate = res_dir.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
        {
            let sibling = parent.join("fdbase-speech-macos");
            if sibling.is_file() {
                return Some(sibling);
            }
        }
        for dev_rel in [
            "apps/NSH/native/speech-macos/.build/release/fdbase-speech-macos",
            "apps/NSH/native/speech-macos/.build/debug/fdbase-speech-macos",
            "native/speech-macos/.build/release/fdbase-speech-macos",
            "native/speech-macos/.build/debug/fdbase-speech-macos",
        ] {
            let candidate = PathBuf::from(dev_rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    /// Returns current on-device speech dictation availability and session state.
    pub async fn status(&self) -> SpeechStatusSnapshot {
        let helper_path = self.resolve_helper_binary();
        let guard = self.inner.lock().await;
        SpeechStatusSnapshot {
            available: helper_path.is_some(),
            active: guard.active,
            generation: guard.active_generation,
            backend: guard.backend.clone(),
            locale: guard.locale.clone(),
            transcript: guard.latest_transcript.clone(),
            helper_path: helper_path.map(|p| p.to_string_lossy().to_string()),
        }
    }

    /// Starts a new dictation session with a freshly incremented monotonic `generation`.
    pub async fn start(
        &self,
        input: SpeechStartInput,
    ) -> Result<SpeechStatusSnapshot, (String, String)> {
        let helper_path = self.resolve_helper_binary().ok_or_else(|| {
            (
                "SPEECH_HELPER_UNAVAILABLE".to_string(),
                "Native speech helper binary (fdbase-speech-macos) is not built or bundled."
                    .to_string(),
            )
        })?;

        let next_gen = self.generation_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let locale = input
            .locale
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let mut guard = self.inner.lock().await;
        ensure_helper_running(
            &mut guard,
            &helper_path,
            self.inner.clone(),
            self.events_tx.clone(),
            self.event_replay.clone(),
        )?;

        guard.active = true;
        guard.active_generation = next_gen;
        guard.locale = locale.clone();
        guard.latest_transcript.clear();

        let cmd = SpeechCommand {
            cmd: "start".to_string(),
            generation: Some(next_gen),
            locale: locale.clone(),
        };
        send_command_locked(&mut guard, &cmd).await?;

        Ok(SpeechStatusSnapshot {
            available: true,
            active: true,
            generation: next_gen,
            backend: guard.backend.clone(),
            locale: guard.locale.clone(),
            transcript: String::new(),
            helper_path: Some(helper_path.to_string_lossy().to_string()),
        })
    }

    /// Stops active dictation, requests final transcript flush, and returns the snapshot.
    pub async fn stop(&self) -> Result<SpeechStatusSnapshot, (String, String)> {
        let helper_path = self.resolve_helper_binary();
        let mut guard = self.inner.lock().await;
        let active_gen = guard.active_generation;
        if guard.active {
            let cmd = SpeechCommand {
                cmd: "stop".to_string(),
                generation: Some(active_gen),
                locale: None,
            };
            let _ = send_command_locked(&mut guard, &cmd).await;
            guard.active = false;
        }
        Ok(SpeechStatusSnapshot {
            available: helper_path.is_some(),
            active: false,
            generation: active_gen,
            backend: guard.backend.clone(),
            locale: guard.locale.clone(),
            transcript: guard.latest_transcript.clone(),
            helper_path: helper_path.map(|p| p.to_string_lossy().to_string()),
        })
    }

    /// Cancels active dictation immediately and increments generation to discard late callbacks.
    pub async fn cancel(&self) -> Result<SpeechStatusSnapshot, (String, String)> {
        let helper_path = self.resolve_helper_binary();
        let cancel_gen = self.generation_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let mut guard = self.inner.lock().await;
        let prev_gen = guard.active_generation;
        guard.active = false;
        guard.active_generation = cancel_gen;
        guard.latest_transcript.clear();

        if guard.helper.is_some() {
            let cmd = SpeechCommand {
                cmd: "cancel".to_string(),
                generation: Some(prev_gen),
                locale: None,
            };
            let _ = send_command_locked(&mut guard, &cmd).await;
        }

        Ok(SpeechStatusSnapshot {
            available: helper_path.is_some(),
            active: false,
            generation: cancel_gen,
            backend: guard.backend.clone(),
            locale: guard.locale.clone(),
            transcript: String::new(),
            helper_path: helper_path.map(|p| p.to_string_lossy().to_string()),
        })
    }

    /// Cleanly terminates the helper child process during NSH shutdown.
    pub async fn shutdown(&self) {
        let mut guard = self.inner.lock().await;
        guard.active = false;
        if let Some(mut helper) = guard.helper.take() {
            let quit = SpeechCommand {
                cmd: "quit".to_string(),
                generation: Some(guard.active_generation),
                locale: None,
            };
            if let Ok(line) = serde_json::to_string(&quit) {
                let _ = helper.stdin.write_all(format!("{line}\n").as_bytes()).await;
                let _ = helper.stdin.flush().await;
            }
            drop(helper.stdin);
            let _ =
                tokio::time::timeout(std::time::Duration::from_millis(500), helper.child.wait())
                    .await;
            let _ = helper.child.start_kill();
        }
    }
}

fn default_backend_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos_speech_helper"
    } else {
        "unsupported"
    }
}

/// Parses a single JSONL line from the speech helper stdout.
pub fn parse_helper_event_line(line: &str) -> Option<SpeechHelperEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    serde_json::from_str::<SpeechHelperEvent>(trimmed).ok()
}

/// Maps a helper event to an `EdgeEvent` kind and payload, filtering stale generations.
pub fn map_helper_event_to_edge(
    event: &SpeechHelperEvent,
    active_generation: u64,
) -> Option<(&'static str, serde_json::Value)> {
    if let Some(ev_gen) = event.generation
        && active_generation > 0
        && ev_gen != active_generation
    {
        return None;
    }

    match event.kind.as_str() {
        "downloading" => Some((
            "speech_dictation_downloading",
            serde_json::json!({
                "generation": event.generation.unwrap_or(active_generation),
                "progress": event.progress.unwrap_or(0.0).clamp(0.0, 1.0),
                "backend": event.backend,
                "locale": event.locale,
            }),
        )),
        "partial" => Some((
            "speech_dictation_partial",
            serde_json::json!({
                "generation": event.generation.unwrap_or(active_generation),
                "text": event.text.as_deref().unwrap_or(""),
                "locale": event.locale,
            }),
        )),
        "final" => Some((
            "speech_dictation_final",
            serde_json::json!({
                "generation": event.generation.unwrap_or(active_generation),
                "text": event.text.as_deref().unwrap_or(""),
                "locale": event.locale,
            }),
        )),
        "level" => Some((
            "speech_dictation_level",
            serde_json::json!({
                "generation": event.generation.unwrap_or(active_generation),
                "rms": event.rms.unwrap_or(0.0),
            }),
        )),
        "stopped" => Some((
            "speech_dictation_stopped",
            serde_json::json!({
                "generation": event.generation.unwrap_or(active_generation),
            }),
        )),
        "error" => Some((
            "speech_dictation_error",
            serde_json::json!({
                "generation": event.generation.unwrap_or(active_generation),
                "code": event.code.as_deref().unwrap_or("SPEECH_ERROR"),
                "message": event.message.as_deref().unwrap_or("Speech dictation error"),
            }),
        )),
        _ => None,
    }
}

fn ensure_helper_running(
    guard: &mut SpeechSessionState,
    helper_path: &Path,
    inner: Arc<Mutex<SpeechSessionState>>,
    events_tx: broadcast::Sender<EdgeEvent>,
    event_replay: Arc<EdgeEventReplayRing>,
) -> Result<(), (String, String)> {
    if let Some(ref mut existing) = guard.helper {
        match existing.child.try_wait() {
            Ok(None) => return Ok(()),
            _ => {
                guard.helper = None;
            }
        }
    }

    let mut child = Command::new(helper_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            (
                "SPEECH_HELPER_SPAWN_FAILED".to_string(),
                format!("failed to spawn speech helper: {e}"),
            )
        })?;

    let stdin = child.stdin.take().ok_or_else(|| {
        (
            "SPEECH_HELPER_PIPE_ERROR".to_string(),
            "speech helper stdin unavailable".to_string(),
        )
    })?;
    let stdout = child.stdout.take().ok_or_else(|| {
        (
            "SPEECH_HELPER_PIPE_ERROR".to_string(),
            "speech helper stdout unavailable".to_string(),
        )
    })?;

    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Some(ev) = parse_helper_event_line(&line) else {
                continue;
            };
            let active_gen = {
                let mut state = inner.lock().await;
                if let Some(ref backend) = ev.backend {
                    state.backend = backend.clone();
                }
                if let Some(ref locale) = ev.locale {
                    state.locale = Some(locale.clone());
                }
                let matches_gen = ev.generation.is_none_or(|g| g == state.active_generation);
                if matches_gen {
                    match ev.kind.as_str() {
                        "partial" | "final" => {
                            if let Some(ref text) = ev.text {
                                state.latest_transcript = text.clone();
                            }
                        }
                        "stopped" | "error" => {
                            state.active = false;
                        }
                        _ => {}
                    }
                }
                state.active_generation
            };

            if let Some((kind, payload)) = map_helper_event_to_edge(&ev, active_gen) {
                event_replay.emit(&events_tx, kind, payload);
            }
        }
    });

    guard.helper = Some(HelperProcess { child, stdin });
    Ok(())
}

async fn send_command_locked(
    guard: &mut SpeechSessionState,
    cmd: &SpeechCommand,
) -> Result<(), (String, String)> {
    let helper = guard.helper.as_mut().ok_or_else(|| {
        (
            "SPEECH_HELPER_NOT_RUNNING".to_string(),
            "speech helper is not running".to_string(),
        )
    })?;
    let line =
        serde_json::to_string(cmd).map_err(|e| ("SERIALIZE_ERROR".to_string(), e.to_string()))?;
    helper
        .stdin
        .write_all(format!("{line}\n").as_bytes())
        .await
        .map_err(|e| ("SPEECH_HELPER_IO_ERROR".to_string(), e.to_string()))?;
    helper
        .stdin
        .flush()
        .await
        .map_err(|e| ("SPEECH_HELPER_IO_ERROR".to_string(), e.to_string()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn parse_and_filter_stale_generation_events() {
        let partial_line =
            r#"{"type":"partial","generation":2,"text":"你好 FDBase","locale":"zh-Hans"}"#;
        let parsed = parse_helper_event_line(partial_line).expect("parse partial");
        assert_eq!(parsed.kind, "partial");
        assert_eq!(parsed.generation, Some(2));
        assert_eq!(parsed.text.as_deref(), Some("你好 FDBase"));

        // Matching generation passes through.
        let mapped = map_helper_event_to_edge(&parsed, 2).expect("matching gen");
        assert_eq!(mapped.0, "speech_dictation_partial");
        assert_eq!(mapped.1["text"], "你好 FDBase");
        assert_eq!(mapped.1["generation"], 2);

        // Stale generation is dropped to prevent cross-session bleed.
        assert!(map_helper_event_to_edge(&parsed, 3).is_none());

        // Download progress is clamped to [0, 1].
        let dl = parse_helper_event_line(
            r#"{"type":"downloading","generation":3,"progress":1.4,"backend":"speech_analyzer","locale":"zh-Hans"}"#,
        )
        .expect("parse downloading");
        let mapped_dl = map_helper_event_to_edge(&dl, 3).expect("downloading");
        assert_eq!(mapped_dl.0, "speech_dictation_downloading");
        assert_eq!(mapped_dl.1["progress"], 1.0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn supervisor_spawns_jsonl_helper_streams_events_and_cancels_cleanly() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let script_path = dir.path().join("fdbase-speech-macos");
        let script = r#"#!/bin/sh
echo '{"type":"ready","backend":"mock_helper","available":true}'
while IFS= read -r line; do
  case "$line" in
    *'"cmd":"start"'*)
      echo '{"type":"partial","generation":1,"text":"hello FDBase","locale":"en-US"}'
      ;;
    *'"cmd":"stop"'*)
      echo '{"type":"final","generation":1,"text":"hello FDBase world","locale":"en-US"}'
      echo '{"type":"stopped","generation":1}'
      ;;
    *'"cmd":"cancel"'*)
      echo '{"type":"stopped","generation":1}'
      ;;
    *'"cmd":"quit"'*)
      exit 0
      ;;
  esac
done
"#;
        std::fs::write(&script_path, script).expect("write fake helper");
        let mut perms = std::fs::metadata(&script_path).expect("meta").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script_path, perms).expect("chmod");

        let (tx, mut rx) = broadcast::channel(32);
        let replay = Arc::new(EdgeEventReplayRing::default());
        let supervisor = SpeechSupervisor::new(Some(dir.path().to_path_buf()), tx, replay);

        let st0 = supervisor.status().await;
        assert!(st0.available);
        assert!(!st0.active);

        let started = supervisor
            .start(SpeechStartInput {
                locale: Some("en-US".to_string()),
            })
            .await
            .expect("start");
        assert!(started.active);
        assert_eq!(started.generation, 1);

        let ev1 = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("partial timeout")
            .expect("partial recv");
        assert_eq!(ev1.kind, "speech_dictation_partial");
        assert_eq!(ev1.payload["text"], "hello FDBase");

        let stopped = supervisor.stop().await.expect("stop");
        assert!(!stopped.active);

        let ev2 = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("final timeout")
            .expect("final recv");
        assert_eq!(ev2.kind, "speech_dictation_final");
        assert_eq!(ev2.payload["text"], "hello FDBase world");

        let cancelled = supervisor.cancel().await.expect("cancel");
        assert_eq!(cancelled.generation, 2);
        supervisor.shutdown().await;
    }
}
