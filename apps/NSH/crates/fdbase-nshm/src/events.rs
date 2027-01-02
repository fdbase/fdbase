//! Zero-IPC in-process event stream bridge for NSH `Callback<String>` listeners.
//!
//! Converts `edge_core::ipc::EdgeEvent` into the unified `EdgeEventEnvelope` JSON format
//! (`{ seq, event_type, ts_ms, payload }`), coalesces high-frequency `local_run_event` text
//! deltas (16ms window), throttles `audio_level` meter frames (50ms / 20Hz), and exits
//! immediately when the NSH `Stop` handle is dropped or invoked (so `nsh test` never hangs).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::{Notify, broadcast, mpsc};

use edge_core::ipc::{EdgeEvent, EdgeEventReplayRing};

const AUDIO_LEVEL_THROTTLE: Duration = Duration::from_millis(50);
const RUN_DELTA_BATCH_WINDOW: Duration = Duration::from_millis(16);
const MAX_COALESCED_DELTA_CHARS: usize = 65_536;

/// Unified JSON envelope delivered to NSH TSX `nativeBridge.onEvent(...)`.
#[derive(Debug, Clone, Serialize)]
pub struct NshEdgeEventEnvelope {
    pub seq: u64,
    pub event_type: String,
    pub ts_ms: u64,
    pub payload: serde_json::Value,
}

impl NshEdgeEventEnvelope {
    pub fn from_edge_event(ev: &EdgeEvent) -> Self {
        let ts_ms = chrono::DateTime::parse_from_rfc3339(&ev.timestamp)
            .ok()
            .map(|dt| dt.timestamp_millis().max(0) as u64)
            .unwrap_or_else(now_ms);
        Self {
            seq: ev.event_seq,
            event_type: ev.kind.clone(),
            ts_ms,
            payload: ev.payload.clone(),
        }
    }

    pub fn to_json_string(&self) -> Option<String> {
        serde_json::to_string(self).ok()
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_coalescable_run_delta(ev: &EdgeEvent) -> bool {
    if ev.kind != "local_run_event" {
        return false;
    }
    let Some(obj) = ev.payload.as_object() else {
        return false;
    };
    let kind = obj
        .get("kind")
        .or_else(|| obj.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_delta = matches!(
        kind.as_str(),
        "" | "delta"
            | "text_delta"
            | "thinking_delta"
            | "output_delta"
            | "stdout"
            | "assistant_delta"
    );
    is_delta
        && (obj.get("delta").and_then(|v| v.as_str()).is_some()
            || obj.get("text").and_then(|v| v.as_str()).is_some()
            || obj.get("content").and_then(|v| v.as_str()).is_some())
}

fn try_merge_run_delta(acc: &mut EdgeEvent, next: &EdgeEvent) -> bool {
    let (Some(a), Some(b)) = (acc.payload.as_object_mut(), next.payload.as_object()) else {
        return false;
    };
    if a.get("runId") != b.get("runId")
        || a.get("kind") != b.get("kind")
        || a.get("type") != b.get("type")
        || a.get("messageId") != b.get("messageId")
    {
        return false;
    }
    for key in ["delta", "text", "content"] {
        if let Some(add) = b.get(key).and_then(|v| v.as_str()) {
            let cur = a.get(key).and_then(|v| v.as_str()).unwrap_or("");
            if cur.len() + add.len() > MAX_COALESCED_DELTA_CHARS {
                return false;
            }
            a.insert(
                key.to_string(),
                serde_json::Value::String(format!("{cur}{add}")),
            );
        }
    }
    acc.event_seq = next.event_seq;
    acc.timestamp = next.timestamp.clone();
    true
}

/// Handle returned by [`spawn_event_pump`]; calling [`EventPumpHandle::stop`] immediately
/// terminates the Tokio pump task and closes the receiver channel.
pub struct EventPumpHandle {
    stopped: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl EventPumpHandle {
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
}

/// Spawns a coalescing/throttling event pump on `rt` that feeds serialized `NshEdgeEventEnvelope`
/// JSON strings into an `mpsc::UnboundedReceiver<String>` consumed on NSH's engine thread.
pub fn spawn_event_pump(
    rt: &tokio::runtime::Handle,
    events_tx: &broadcast::Sender<EdgeEvent>,
    replay: Arc<EdgeEventReplayRing>,
    after_seq: u64,
) -> (mpsc::UnboundedReceiver<String>, EventPumpHandle) {
    let (out_tx, out_rx) = mpsc::unbounded_channel();
    let mut rx = events_tx.subscribe();
    let events_tx_for_observer = events_tx.clone();
    let stopped = Arc::new(AtomicBool::new(false));
    let notify = Arc::new(Notify::new());
    let stop_flag = stopped.clone();
    let stop_notify = notify.clone();

    rt.spawn(async move {
        let _eventkit_observer =
            crate::eventkit::observe_store_changes(events_tx_for_observer, replay.clone());
        let mut last_seq = after_seq;
        if after_seq > 0 {
            for ev in replay.events_after(after_seq) {
                if stop_flag.load(Ordering::Relaxed) {
                    return;
                }
                last_seq = last_seq.max(ev.event_seq);
                if let Some(json) = NshEdgeEventEnvelope::from_edge_event(&ev).to_json_string()
                    && out_tx.send(json).is_err()
                {
                    return;
                }
            }
        }

        let mut last_audio_emit = Instant::now() - AUDIO_LEVEL_THROTTLE;
        let mut pending_audio: Option<EdgeEvent> = None;
        let mut pending_run: Option<EdgeEvent> = None;
        let mut flush_tick = tokio::time::interval(RUN_DELTA_BATCH_WINDOW);
        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                biased;
                _ = stop_notify.notified() => break,
                _ = flush_tick.tick() => {
                    if let Some(ev) = pending_run.take()
                        && let Some(json) = NshEdgeEventEnvelope::from_edge_event(&ev).to_json_string()
                        && out_tx.send(json).is_err()
                    {
                        break;
                    }
                    if last_audio_emit.elapsed() >= AUDIO_LEVEL_THROTTLE
                        && let Some(ev) = pending_audio.take()
                    {
                        last_audio_emit = Instant::now();
                        if let Some(json) = NshEdgeEventEnvelope::from_edge_event(&ev).to_json_string()
                            && out_tx.send(json).is_err()
                        {
                            break;
                        }
                    }
                }
                item = rx.recv() => {
                    match item {
                        Ok(ev) => {
                            if ev.event_seq > 0 && ev.event_seq <= last_seq {
                                continue;
                            }
                            last_seq = last_seq.max(ev.event_seq);

                            if ev.kind == "audio_level" {
                                if last_audio_emit.elapsed() >= AUDIO_LEVEL_THROTTLE {
                                    last_audio_emit = Instant::now();
                                    pending_audio = None;
                                    if let Some(json) = NshEdgeEventEnvelope::from_edge_event(&ev).to_json_string()
                                        && out_tx.send(json).is_err()
                                    {
                                        break;
                                    }
                                } else {
                                    pending_audio = Some(ev);
                                }
                                continue;
                            }

                            if is_coalescable_run_delta(&ev) {
                                if let Some(ref mut acc) = pending_run {
                                    if try_merge_run_delta(acc, &ev) {
                                        continue;
                                    }
                                    if let Some(prev) = pending_run.replace(ev)
                                        && let Some(json) = NshEdgeEventEnvelope::from_edge_event(&prev).to_json_string()
                                        && out_tx.send(json).is_err()
                                    {
                                        break;
                                    }
                                } else {
                                    pending_run = Some(ev);
                                }
                                continue;
                            }

                            // Flush pending coalesced run delta before delivering ordered control event.
                            if let Some(prev) = pending_run.take()
                                && let Some(json) = NshEdgeEventEnvelope::from_edge_event(&prev).to_json_string()
                                && out_tx.send(json).is_err()
                            {
                                break;
                            }
                            if let Some(json) = NshEdgeEventEnvelope::from_edge_event(&ev).to_json_string()
                                && out_tx.send(json).is_err()
                            {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
            if stop_flag.load(Ordering::Relaxed) {
                break;
            }
        }
    });

    (out_rx, EventPumpHandle { stopped, notify })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn event_pump_coalesces_deltas_and_exits_promptly_on_stop() {
        let (tx, _) = broadcast::channel(32);
        let replay = Arc::new(EdgeEventReplayRing::default());
        let (mut rx, handle) =
            spawn_event_pump(&tokio::runtime::Handle::current(), &tx, replay.clone(), 0);

        replay.emit(
            &tx,
            "local_run_event",
            serde_json::json!({ "runId": "r1", "kind": "delta", "delta": "hel" }),
        );
        replay.emit(
            &tx,
            "local_run_event",
            serde_json::json!({ "runId": "r1", "kind": "delta", "delta": "lo" }),
        );
        replay.emit(&tx, "run_completed", serde_json::json!({ "runId": "r1" }));

        let first = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("first msg timeout")
            .expect("first msg");
        let second = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("second msg timeout")
            .expect("second msg");

        let v1: serde_json::Value = serde_json::from_str(&first).expect("json 1");
        let v2: serde_json::Value = serde_json::from_str(&second).expect("json 2");
        assert_eq!(v1["event_type"], "local_run_event");
        assert_eq!(v1["payload"]["delta"], "hello");
        assert_eq!(v2["event_type"], "run_completed");

        handle.stop();
        let closed = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("stop should close promptly");
        assert!(closed.is_none());
    }

    #[tokio::test]
    async fn event_pump_coalesces_text_and_thinking_deltas_without_cross_mixing() {
        let (tx, _) = broadcast::channel(32);
        let replay = Arc::new(EdgeEventReplayRing::default());
        let (mut rx, handle) =
            spawn_event_pump(&tokio::runtime::Handle::current(), &tx, replay.clone(), 0);

        replay.emit(
            &tx,
            "local_run_event",
            serde_json::json!({ "runId": "r2", "type": "thinking_delta", "text": "plan " }),
        );
        replay.emit(
            &tx,
            "local_run_event",
            serde_json::json!({ "runId": "r2", "type": "thinking_delta", "text": "step 1" }),
        );
        replay.emit(
            &tx,
            "local_run_event",
            serde_json::json!({ "runId": "r2", "type": "text_delta", "text": "Answer: " }),
        );
        replay.emit(
            &tx,
            "local_run_event",
            serde_json::json!({ "runId": "r2", "type": "text_delta", "text": "42" }),
        );
        replay.emit(
            &tx,
            "local_run_event",
            serde_json::json!({ "runId": "r2", "type": "done" }),
        );

        let mut received = Vec::new();
        for _ in 0..3 {
            let raw = tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .expect("recv timeout")
                .expect("recv item");
            received.push(serde_json::from_str::<serde_json::Value>(&raw).expect("json"));
        }

        assert_eq!(received[0]["payload"]["type"], "thinking_delta");
        assert_eq!(received[0]["payload"]["text"], "plan step 1");
        assert_eq!(received[1]["payload"]["type"], "text_delta");
        assert_eq!(received[1]["payload"]["text"], "Answer: 42");
        assert_eq!(received[2]["payload"]["type"], "done");

        handle.stop();
    }
}
