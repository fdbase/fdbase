import type { EdgeEventEnvelope } from "../../lib/types";
import { activeRecording, recordingSeconds } from "../../lib/store";
import type { DetectedMeetingAlert } from "./MeetingAlertsStrip";
import { type CaptureMode, meetingsBridge, type TranscriptSegment } from "./meetingsBridge";

export interface SignalLike<T> {
  (): T;
  set: (v: T) => void;
  update: (fn: (prev: T) => T) => void;
}

export interface MeetingsEventBindContext {
  isZh: () => boolean;
  recording: SignalLike<boolean>;
  paused: SignalLike<boolean>;
  durationSec: SignalLike<number>;
  levelDb: SignalLike<number>;
  tccWarning: SignalLike<boolean>;
  tapFallbackReason: SignalLike<string | null>;
  captureError: SignalLike<string | null>;
  detectedMeeting: SignalLike<DetectedMeetingAlert | null>;
  flacChunkCount: SignalLike<number>;
  flacChunkBytes: SignalLike<number>;
  speechActive: SignalLike<boolean>;
  partialTranscript: SignalLike<string>;
  segments: SignalLike<TranscriptSegment[]>;
  captureMode: SignalLike<CaptureMode>;
  currentElapsedMs: () => number;
  getRunningSinceMs: () => number | null;
  setRunningSinceMs: (v: number | null) => void;
  setAccumulatedMs: (v: number) => void;
  getUtteranceStartMs: () => number | null;
  setUtteranceStartMs: (v: number | null) => void;
}

export function bindMeetingsBridgeEvents(ctx: MeetingsEventBindContext): () => void {
  return meetingsBridge.onEvent((ev: EdgeEventEnvelope) => {
    const kind = ev.event_type;
    const payload = ev.payload ?? {};

    if (kind === "audio.level" || kind === "audio_level") {
      const rawDb = payload.rmsDbfs ?? payload.rms_dbfs ?? payload.levelDb ?? payload.level_db;
      const db = Number(rawDb ?? -60);
      if (Number.isFinite(db)) ctx.levelDb.set(db);
      const secRaw = payload.durationSec ?? payload.duration_sec;
      if (secRaw !== undefined && secRaw !== null) {
        const sec = Number(secRaw);
        if (Number.isFinite(sec) && sec >= ctx.durationSec()) {
          ctx.durationSec.set(sec);
          recordingSeconds.set(sec);
        }
      }
      if (payload.tccPermissionSuspected === true || payload.tcc_permission_suspected === true) {
        ctx.tccWarning.set(true);
      }
    } else if (kind === "audio_recording_state" || kind === "audio.status") {
      const isRec = Boolean(payload.active ?? payload.recording);
      const isPaused = Boolean(payload.paused);
      ctx.recording.set(isRec);
      ctx.paused.set(isPaused);
      activeRecording.set(isRec);
      const startedAt = Number(payload.startedAtMs ?? payload.started_at_ms);
      if (isRec && Number.isFinite(startedAt) && startedAt > 0 && ctx.getRunningSinceMs() === null && !isPaused) {
        ctx.setRunningSinceMs(startedAt);
        ctx.setAccumulatedMs(0);
      }
      if (payload.tccPermissionSuspected === true || payload.tcc_permission_suspected === true) {
        ctx.tccWarning.set(true);
      }
      const fallback = payload.tapFallbackReason ?? payload.tap_fallback_reason;
      if (typeof fallback === "string" && fallback.trim()) ctx.tapFallbackReason.set(fallback.trim());
      if (typeof payload.error === "string" && payload.error.trim()) ctx.captureError.set(payload.error.trim());
      if (!isRec) ctx.setRunningSinceMs(null);
    } else if (kind === "audio_segment_ready") {
      const sizeBytes = Number(payload.sizeBytes ?? payload.size_bytes ?? 0);
      ctx.flacChunkCount.update((n) => n + 1);
      if (Number.isFinite(sizeBytes) && sizeBytes > 0) ctx.flacChunkBytes.update((b) => b + sizeBytes);
    } else if (kind === "meeting_detected") {
      const appName = String(payload.appName ?? payload.app_name ?? "Tencent Meeting");
      const processId = Number(payload.processId ?? payload.process_id ?? 0);
      const bundleOrExe = String(payload.bundleOrExe ?? payload.bundle_or_exe ?? "com.tencent.meeting");
      if (!ctx.recording()) ctx.detectedMeeting.set({ appName, processId, bundleOrExe });
    } else if (kind === "speech_dictation_partial") {
      const text = String(payload.text ?? "");
      if (text.trim() && ctx.getUtteranceStartMs() === null) ctx.setUtteranceStartMs(ctx.currentElapsedMs());
      ctx.partialTranscript.set(text);
    } else if (kind === "speech_dictation_final") {
      const text = String(payload.text ?? "").trim();
      ctx.partialTranscript.set("");
      if (!text) {
        ctx.setUtteranceStartMs(null);
        return;
      }
      const endMs = Math.max(500, ctx.currentElapsedMs());
      const uStart = ctx.getUtteranceStartMs();
      const startMs = uStart !== null ? Math.min(uStart, endMs) : Math.max(0, endMs - 3000);
      ctx.setUtteranceStartMs(null);
      const idx = ctx.segments().length;
      ctx.segments.update((list) => [
        ...list,
        {
          segmentId: `asr-${Date.now()}-${idx}`,
          index: idx,
          startMs,
          endMs: Math.max(startMs + 500, endMs),
          channel: "mic",
          speakerLabel: ctx.isZh() ? "我 (本机听写)" : "Me (Local ASR)",
          text,
          confidence: null,
        },
      ]);
    } else if (kind === "speech_dictation_stopped") {
      ctx.speechActive.set(false);
      ctx.partialTranscript.set("");
      ctx.setUtteranceStartMs(null);
    } else if (kind === "speech_dictation_error") {
      ctx.speechActive.set(false);
      ctx.partialTranscript.set("");
      ctx.setUtteranceStartMs(null);
      const msg = String(payload.message ?? payload.code ?? "Speech dictation error");
      ctx.captureError.set(
        ctx.isZh() ? `本机实时听写异常：${msg}（录音仍正常继续）` : `On-device speech error: ${msg} (recording continues)`,
      );
    } else if (kind === "audio.transcript_segment" || kind === "transcript_segment") {
      const text = String(payload.text ?? "").trim();
      if (!text) return;
      ctx.segments.update((list) => [
        ...list,
        {
          segmentId: String(payload.segmentId ?? `seg-${Date.now()}-${list.length}`),
          index: Number(payload.index ?? list.length),
          startMs: Number(payload.startMs ?? ctx.durationSec() * 1000),
          endMs: Number(payload.endMs ?? (ctx.durationSec() + 5) * 1000),
          channel: String(payload.channel ?? (ctx.captureMode() === "system_and_mic" ? "dual_lr" : "mic")),
          speakerLabel: payload.speakerLabel ? String(payload.speakerLabel) : null,
          text,
          confidence: typeof payload.confidence === "number" ? payload.confidence : null,
        },
      ]);
    }
  });
}
