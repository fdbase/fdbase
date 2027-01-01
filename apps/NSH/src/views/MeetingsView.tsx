/**
 * MeetingsView — Native desktop flagship end-to-end `core.meetings` workspace:
 * - Server `/api/v1/meetings` SSOT list & history switcher with graceful offline fallback
 * - PIPL-compliant dual-track / mic recording (FLAC default, device selector, live timer,
 *   real-time dBFS telemetry, TCC / tap-fallback / quota / Tencent Meeting non-intrusive banners)
 * - Live on-device macOS Speech dictation (`speech_dictation_partial` / `speech_dictation_final`)
 * - Server AI Gateway LLM structured minutes generation with template selector + offline fallback
 * - Idempotent 3-way dispatch (Space Page, `meeting_action_items` Table, canonical MemoryHub URI)
 *
 * PIPL Compliance Redline: `enableCrossMeetingVoiceprint` is permanently hard-locked to `false`.
 */
import { cleanup, Clipboard, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale } from "../lib/i18n";
import {
  activeRecording,
  activeServerId,
  activeSpace,
  activeSpaceId,
  navigate,
  pushToast,
  recordingSeconds,
} from "../lib/store";
import type {
  AudioDevice,
  AudioSpoolItem,
  MeetingMinutesTemplate,
  MeetingStatus,
  MeetingSummary,
} from "../lib/types";
import { G2, ToneBadge, ToneButton, ToneIcon } from "../ui";
import { MeetingRecorderBar } from "./meetings/MeetingRecorderBar";
import {
  buildMinutesFromLoadedDetail,
  buildMinutesFromServerResponse,
  type CaptureMode,
  type ConsentMode,
  formatDurationSec,
  mapConsentFromServer,
  mapConsentToServer,
  mapLocalSegmentsToUpsert,
  mapServerSegmentToLocal,
  meetingsBridge,
  type StructuredMeetingMinutesPayload,
  type TranscriptSegment,
} from "./meetings/meetingsBridge";
import { MinutesDispatchPanel } from "./meetings/MinutesDispatchPanel";
import { TranscriptSegmentsPane } from "./meetings/TranscriptSegmentsPane";

interface DetectedMeetingAlert {
  appName: string;
  processId: number;
  bundleOrExe: string;
}

async function copyTextToClipboardSafe(value: string): Promise<boolean> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(value);
      return true;
    }
    const fallback = (Clipboard as unknown as { write?: (item: { text: string }) => Promise<void> })
      .write;
    if (typeof fallback === "function") {
      await fallback({ text: value });
      return true;
    }
  } catch {
    // ignore clipboard errors in headless runners
  }
  return false;
}

function formatMeetingStatusLabel(status: MeetingStatus | string, isZh: boolean): string {
  switch (status) {
    case "in_progress":
      return isZh ? "进行中" : "In Progress";
    case "completed":
      return isZh ? "已完成" : "Completed";
    case "cancelled":
      return isZh ? "已取消" : "Cancelled";
    case "scheduled":
    default:
      return isZh ? "已排期" : "Scheduled";
  }
}

function meetingStatusTone(status: MeetingStatus | string): "neutral" | "accent" | "warning" | "danger" | "success" {
  switch (status) {
    case "in_progress":
      return "danger";
    case "completed":
      return "success";
    case "cancelled":
      return "warning";
    default:
      return "neutral";
  }
}

export function MeetingsView(): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  // Server SSOT meetings state
  const serverMeetings = signal<MeetingSummary[]>([]);
  const loadingMeetings = signal(false);
  const serverOnline = signal(true);
  const activeMeetingId = signal<string | null>(null);

  // Recorder & device state
  const title = signal(isZh() ? "例会同步纪要" : "Team Sync Meeting");
  const captureMode = signal<CaptureMode>("system_and_mic");
  const consentMode = signal<ConsentMode>("explicit_banner");
  const selectedDeviceId = signal<string>("");
  const recording = signal(false);
  const paused = signal(false);
  const busy = signal(false);
  const durationSec = signal(0);
  const levelDb = signal(-60);
  const sessionId = signal<string>(`cap-${Date.now()}`);
  const devices = signal<AudioDevice[]>([]);
  const spoolItems = signal<AudioSpoolItem[]>([]);
  const segments = signal<TranscriptSegment[]>([]);

  // Live telemetry & compliance alert banners
  const tccWarning = signal(false);
  const tapFallbackReason = signal<string | null>(null);
  const captureError = signal<string | null>(null);
  const detectedMeeting = signal<DetectedMeetingAlert | null>(null);
  const flacChunkCount = signal(0);
  const flacChunkBytes = signal(0);

  // On-device macOS Speech dictation state
  const speechAvailable = signal(false);
  const speechEnabled = signal(false);
  const speechActive = signal(false);
  const speechBackend = signal("");
  const partialTranscript = signal("");

  // Minutes & idempotent 3-way dispatch state
  const minutesTemplate = signal<MeetingMinutesTemplate>("general");
  const minutes = signal<StructuredMeetingMinutesPayload | null>(null);
  const generating = signal(false);
  const renamingSpeaker = signal(false);
  const savingPage = signal(false);
  const savingTable = signal(false);
  const savingMemory = signal(false);
  const savedPageId = signal<string | null>(null);
  const savedTableCount = signal(0);
  const savedMemoryCount = signal(0);

  // Wall-clock elapsed timer internals (pauses cleanly without drifting)
  let accumulatedMs = 0;
  let runningSinceMs: number | null = null;
  let utteranceStartMs: number | null = null;
  let pendingTargetBundleId: string | undefined;

  const currentElapsedMs = (): number => {
    if (runningSinceMs !== null && recording() && !paused()) {
      return accumulatedMs + Math.max(0, Date.now() - runningSinceMs);
    }
    return accumulatedMs > 0 ? accumulatedMs : durationSec() * 1000;
  };

  const syncTimerReadout = () => {
    if (!recording() || paused() || runningSinceMs === null) return;
    const totalSec = Math.floor((accumulatedMs + Math.max(0, Date.now() - runningSinceMs)) / 1000);
    durationSec.set(totalSec);
    recordingSeconds.set(totalSec);
  };

  const timerHandle = setInterval(syncTimerReadout, 1000);

  const resetDispatchState = () => {
    savedPageId.set(null);
    savedTableCount.set(0);
    savedMemoryCount.set(0);
  };

  const complianceText = () => meetingsBridge.complianceNotice(resolvedLocale());

  const loadServerMeetings = async () => {
    loadingMeetings.set(true);
    try {
      const spaceId = activeSpaceId();
      const list = await apiClient.listMeetings(spaceId ? { space_id: spaceId, limit: 30 } : { limit: 30 });
      serverMeetings.set(list);
      serverOnline.set(true);
    } catch {
      serverOnline.set(false);
    } finally {
      loadingMeetings.set(false);
    }
  };

  const refreshAudioState = async () => {
    const sid = activeServerId() || "local";
    const [devList, st, spool, speechSt] = await Promise.all([
      meetingsBridge.listDevices().catch(() => [] as AudioDevice[]),
      meetingsBridge.status().catch(() => null),
      meetingsBridge.spoolList(sid).catch(() => [] as AudioSpoolItem[]),
      meetingsBridge.speechDictationStatus().catch(() => null),
    ]);
    devices.set(devList);
    if (!selectedDeviceId() && devList.length > 0) {
      const defaultMic = devList.find((d) => d.isDefault && d.kind === "mic") ?? devList.find((d) => d.isDefault);
      if (defaultMic) selectedDeviceId.set(defaultMic.id);
    }
    spoolItems.set(spool);

    if (speechSt) {
      speechAvailable.set(Boolean(speechSt.available));
      speechActive.set(Boolean(speechSt.active));
      speechBackend.set(speechSt.backend || "");
      if (speechSt.available) {
        speechEnabled.set(true);
      }
    }

    if (st) {
      const isRec = Boolean(st.recording || st.active);
      const isPaused = Boolean(st.paused);
      recording.set(isRec);
      paused.set(isPaused);
      activeRecording.set(isRec);
      tccWarning.set(Boolean(st.tccPermissionSuspected));
      if (st.tapFallbackReason) tapFallbackReason.set(st.tapFallbackReason);
      if (st.sessionId) sessionId.set(st.sessionId);
      if (st.meetingId) activeMeetingId.set(st.meetingId);
      if (typeof st.levelDb === "number") levelDb.set(st.levelDb);

      if (isRec) {
        if (typeof st.startedAtMs === "number" && st.startedAtMs > 0) {
          accumulatedMs = 0;
          runningSinceMs = isPaused ? null : st.startedAtMs;
          const secs = Math.floor(Math.max(0, Date.now() - st.startedAtMs) / 1000);
          durationSec.set(secs);
          recordingSeconds.set(secs);
        } else {
          const secs = st.durationSec ?? 0;
          accumulatedMs = secs * 1000;
          runningSinceMs = isPaused ? null : Date.now();
          durationSec.set(secs);
          recordingSeconds.set(secs);
        }
      } else {
        durationSec.set(st.durationSec ?? 0);
        recordingSeconds.set(st.durationSec ?? 0);
      }
    }
  };

  void refreshAudioState();
  void loadServerMeetings();

  const stopEvents = meetingsBridge.onEvent((ev) => {
    const kind = ev.event_type;
    const payload = ev.payload ?? {};

    if (kind === "audio.level" || kind === "audio_level") {
      const rawDb =
        payload.rmsDbfs ?? payload.rms_dbfs ?? payload.levelDb ?? payload.level_db;
      const db = Number(rawDb ?? -60);
      if (Number.isFinite(db)) levelDb.set(db);

      const secRaw = payload.durationSec ?? payload.duration_sec;
      if (secRaw !== undefined && secRaw !== null) {
        const sec = Number(secRaw);
        if (Number.isFinite(sec) && sec >= durationSec()) {
          durationSec.set(sec);
          recordingSeconds.set(sec);
        }
      }

      if (payload.tccPermissionSuspected === true || payload.tcc_permission_suspected === true) {
        tccWarning.set(true);
      }
    } else if (kind === "audio_recording_state" || kind === "audio.status") {
      const isRec = Boolean(payload.active ?? payload.recording);
      const isPaused = Boolean(payload.paused);
      recording.set(isRec);
      paused.set(isPaused);
      activeRecording.set(isRec);

      const startedAt = Number(payload.startedAtMs ?? payload.started_at_ms);
      if (isRec && Number.isFinite(startedAt) && startedAt > 0 && runningSinceMs === null && !isPaused) {
        runningSinceMs = startedAt;
        accumulatedMs = 0;
      }
      if (payload.tccPermissionSuspected === true || payload.tcc_permission_suspected === true) {
        tccWarning.set(true);
      }
      const fallback = payload.tapFallbackReason ?? payload.tap_fallback_reason;
      if (typeof fallback === "string" && fallback.trim()) {
        tapFallbackReason.set(fallback.trim());
      }
      if (typeof payload.error === "string" && payload.error.trim()) {
        captureError.set(payload.error.trim());
      }
      if (!isRec) {
        runningSinceMs = null;
      }
    } else if (kind === "audio_segment_ready") {
      const sizeBytes = Number(payload.sizeBytes ?? payload.size_bytes ?? 0);
      flacChunkCount.update((n) => n + 1);
      if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
        flacChunkBytes.update((b) => b + sizeBytes);
      }
    } else if (kind === "meeting_detected") {
      // PIPL Compliance: non-intrusive prompt ONLY; NEVER auto-start recording.
      const appName = String(payload.appName ?? payload.app_name ?? "Tencent Meeting");
      const processId = Number(payload.processId ?? payload.process_id ?? 0);
      const bundleOrExe = String(payload.bundleOrExe ?? payload.bundle_or_exe ?? "com.tencent.meeting");
      if (!recording()) {
        detectedMeeting.set({ appName, processId, bundleOrExe });
      }
    } else if (kind === "speech_dictation_partial") {
      const text = String(payload.text ?? "");
      if (text.trim() && utteranceStartMs === null) {
        utteranceStartMs = currentElapsedMs();
      }
      partialTranscript.set(text);
    } else if (kind === "speech_dictation_final") {
      const text = String(payload.text ?? "").trim();
      partialTranscript.set("");
      if (!text) {
        utteranceStartMs = null;
        return;
      }
      const endMs = Math.max(500, currentElapsedMs());
      const startMs = utteranceStartMs !== null ? Math.min(utteranceStartMs, endMs) : Math.max(0, endMs - 3000);
      utteranceStartMs = null;
      const idx = segments().length;
      const nextSeg: TranscriptSegment = {
        segmentId: `asr-${Date.now()}-${idx}`,
        index: idx,
        startMs,
        endMs: Math.max(startMs + 500, endMs),
        channel: "mic",
        speakerLabel: isZh() ? "我 (本机听写)" : "Me (Local ASR)",
        text,
        confidence: null,
      };
      segments.update((list) => [...list, nextSeg]);
    } else if (kind === "speech_dictation_stopped") {
      speechActive.set(false);
      partialTranscript.set("");
      utteranceStartMs = null;
    } else if (kind === "speech_dictation_error") {
      speechActive.set(false);
      partialTranscript.set("");
      utteranceStartMs = null;
      const msg = String(payload.message ?? payload.code ?? "Speech dictation error");
      captureError.set(
        isZh() ? `本机实时听写异常：${msg}（录音仍正常继续）` : `On-device speech error: ${msg} (recording continues)`,
      );
    } else if (kind === "audio.transcript_segment" || kind === "transcript_segment") {
      const text = String(payload.text ?? "").trim();
      if (!text) return;
      const seg: TranscriptSegment = {
        segmentId: String(payload.segmentId ?? `seg-${Date.now()}-${segments().length}`),
        index: Number(payload.index ?? segments().length),
        startMs: Number(payload.startMs ?? durationSec() * 1000),
        endMs: Number(payload.endMs ?? (durationSec() + 5) * 1000),
        channel: String(payload.channel ?? (captureMode() === "system_and_mic" ? "dual_lr" : "mic")),
        speakerLabel: payload.speakerLabel ? String(payload.speakerLabel) : null,
        text,
        confidence: typeof payload.confidence === "number" ? payload.confidence : null,
      };
      segments.update((list) => [...list, seg]);
    }
  });

  cleanup(() => {
    clearInterval(timerHandle);
    stopEvents();
    if (speechActive()) {
      void meetingsBridge.speechDictationStop().catch(() => {});
    }
  });

  const handleNewMeeting = () => {
    if (recording()) {
      pushToast({
        title: isZh() ? "请先停止当前录音再新建会议" : "Stop current recording before creating a new meeting",
        severity: "warning",
      });
      return;
    }
    activeMeetingId.set(null);
    sessionId.set(`cap-${Date.now()}`);
    title.set(isZh() ? "例会同步纪要" : "Team Sync Meeting");
    segments.set([]);
    partialTranscript.set("");
    minutes.set(null);
    durationSec.set(0);
    recordingSeconds.set(0);
    flacChunkCount.set(0);
    flacChunkBytes.set(0);
    tccWarning.set(false);
    tapFallbackReason.set(null);
    captureError.set(null);
    accumulatedMs = 0;
    runningSinceMs = null;
    resetDispatchState();
  };

  const handleSelectServerMeeting = async (meetingId: string) => {
    if (recording()) {
      pushToast({
        title: isZh() ? "录音进行中，暂不可切换历史会议" : "Cannot switch meetings while recording",
        severity: "warning",
      });
      return;
    }
    busy.set(true);
    try {
      const detail = await apiClient.getMeeting(meetingId);
      activeMeetingId.set(detail.meeting.id);
      sessionId.set(detail.meeting.id);
      title.set(detail.meeting.title || (isZh() ? "未命名会议" : "Untitled Meeting"));
      consentMode.set(mapConsentFromServer(detail.meeting.consent_mode));
      const loadedSecs = Math.floor((detail.meeting.audio_duration_ms ?? 0) / 1000);
      durationSec.set(loadedSecs);
      recordingSeconds.set(loadedSecs);
      accumulatedMs = loadedSecs * 1000;
      runningSinceMs = null;
      partialTranscript.set("");
      resetDispatchState();

      const mappedSegs = (detail.segments ?? []).map(mapServerSegmentToLocal);
      segments.set(mappedSegs);
      minutes.set(
        buildMinutesFromLoadedDetail(
          detail,
          activeSpace().slug || activeSpaceId(),
          consentMode(),
        ),
      );
      serverOnline.set(true);
    } catch (err) {
      pushToast({
        title: isZh() ? "加载会议详情失败" : "Failed to load meeting detail",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const startSpeechDictationBestEffort = async () => {
    if (!speechAvailable() || !speechEnabled()) return;
    try {
      const res = await meetingsBridge.speechDictationStart({
        locale: isZh() ? "zh-Hans" : "en-US",
      });
      speechActive.set(Boolean(res.active));
      utteranceStartMs = currentElapsedMs();
    } catch (err) {
      speechActive.set(false);
      pushToast({
        title: isZh() ? "本机实时听写启动失败（录音不受影响）" : "On-device speech failed to start (recording continues)",
        description: err instanceof Error ? err.message : String(err),
        severity: "warning",
      });
    }
  };

  const stopSpeechDictationBestEffort = async () => {
    if (!speechActive()) return;
    try {
      await meetingsBridge.speechDictationStop();
    } catch {
      // ignore stop errors
    } finally {
      speechActive.set(false);
      partialTranscript.set("");
      utteranceStartMs = null;
    }
  };

  const handleStart = async () => {
    busy.set(true);
    tccWarning.set(false);
    tapFallbackReason.set(null);
    captureError.set(null);
    flacChunkCount.set(0);
    flacChunkBytes.set(0);
    partialTranscript.set("");
    try {
      const spaceId = activeSpaceId();
      const spaceSlug = activeSpace().slug || spaceId;
      const meetingTitle = title().trim() || "Meeting Recording";
      let boundMeetingId = activeMeetingId();

      // Bind or create server meeting record (graceful offline fallback — never blocks recording).
      try {
        if (boundMeetingId) {
          const updated = await apiClient.updateMeeting(boundMeetingId, {
            title: meetingTitle,
            status: "in_progress",
            consent_mode: mapConsentToServer(consentMode()),
            started_at: new Date().toISOString(),
          });
          boundMeetingId = updated.meeting.id;
          serverMeetings.update((list) =>
            list.map((m) => (m.id === updated.meeting.id ? updated.meeting : m)),
          );
          serverOnline.set(true);
        } else if (spaceId) {
          const created = await apiClient.createMeeting({
            space_id: spaceId,
            title: meetingTitle,
            status: "in_progress",
            consent_mode: mapConsentToServer(consentMode()),
            started_at: new Date().toISOString(),
          });
          boundMeetingId = created.meeting.id;
          activeMeetingId.set(boundMeetingId);
          serverMeetings.update((list) => [
            created.meeting,
            ...list.filter((m) => m.id !== created.meeting.id),
          ]);
          serverOnline.set(true);
        }
      } catch {
        serverOnline.set(false);
      }

      const st = await meetingsBridge.start({
        mode: captureMode(),
        consentMode: consentMode(),
        enableCrossMeetingVoiceprint: false,
        deviceId: selectedDeviceId() || undefined,
        encodeFlac: true,
        title: meetingTitle,
        spaceSlug,
        serverId: activeServerId() || "local",
        meetingId: boundMeetingId ?? undefined,
        targetProcessBundleId: pendingTargetBundleId,
      });
      pendingTargetBundleId = undefined;
      detectedMeeting.set(null);

      recording.set(true);
      paused.set(false);
      activeRecording.set(true);
      accumulatedMs = 0;
      runningSinceMs = typeof st.startedAtMs === "number" && st.startedAtMs > 0 ? st.startedAtMs : Date.now();
      durationSec.set(0);
      recordingSeconds.set(0);

      if (st.sessionId) sessionId.set(st.sessionId);
      if (typeof st.levelDb === "number") levelDb.set(st.levelDb);
      if (st.tccPermissionSuspected) tccWarning.set(true);
      if (st.tapFallbackReason) tapFallbackReason.set(st.tapFallbackReason);

      await startSpeechDictationBestEffort();

      pushToast({
        title: isZh()
          ? boundMeetingId
            ? "已开始合规录音（FLAC · 已同步服务端会话）"
            : "已开始离线合规录音（FLAC 本机模式）"
          : boundMeetingId
            ? "Recording started (FLAC · synced with server)"
            : "Offline compliant recording started (FLAC local mode)",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "启动录音失败" : "Failed to start recording",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleStartFromDetectedMeeting = async () => {
    const det = detectedMeeting();
    if (!det) return;
    captureMode.set("system_and_mic");
    pendingTargetBundleId = det.bundleOrExe;
    if (!title().trim() || title() === "例会同步纪要" || title() === "Team Sync Meeting") {
      title.set(isZh() ? `${det.appName} 会议纪要` : `${det.appName} Sync`);
    }
    await handleStart();
  };

  const handlePause = async () => {
    busy.set(true);
    try {
      await meetingsBridge.pause();
      if (runningSinceMs !== null) {
        accumulatedMs += Math.max(0, Date.now() - runningSinceMs);
        runningSinceMs = null;
      }
      const frozenSec = Math.floor(accumulatedMs / 1000);
      durationSec.set(frozenSec);
      recordingSeconds.set(frozenSec);
      paused.set(true);
      await stopSpeechDictationBestEffort();
      pushToast({ title: isZh() ? "录音已暂停" : "Recording paused", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: isZh() ? "暂停失败" : "Failed to pause",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleResume = async () => {
    busy.set(true);
    try {
      await meetingsBridge.resume();
      runningSinceMs = Date.now();
      paused.set(false);
      await startSpeechDictationBestEffort();
      pushToast({ title: isZh() ? "录音已继续" : "Recording resumed", severity: "success" });
    } catch (err) {
      pushToast({
        title: isZh() ? "继续录音失败" : "Failed to resume",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleStop = async () => {
    busy.set(true);
    try {
      await stopSpeechDictationBestEffort();
      if (runningSinceMs !== null) {
        accumulatedMs += Math.max(0, Date.now() - runningSinceMs);
        runningSinceMs = null;
      }
      const st = await meetingsBridge.stop();
      recording.set(false);
      paused.set(false);
      activeRecording.set(false);
      levelDb.set(-60);
      const finalSec = Math.max(
        Math.floor(accumulatedMs / 1000),
        typeof st.durationSec === "number" ? st.durationSec : durationSec(),
      );
      durationSec.set(finalSec);
      recordingSeconds.set(finalSec);
      accumulatedMs = 0;

      const sid = activeServerId() || "local";
      let spool = await meetingsBridge.spoolList(sid).catch(() => [] as AudioSpoolItem[]);
      spoolItems.set(spool);

      const boundMeetingId = activeMeetingId() || st.meetingId || null;
      let syncedToServer = false;
      if (boundMeetingId) {
        // 1) Auto-upload newly spooled audio to the existing meetingId (no duplicate meeting!)
        const targetSpoolId =
          st.lastSpoolId ||
          spool.find((item) => item.meetingId === boundMeetingId)?.id ||
          null;
        if (targetSpoolId) {
          try {
            await meetingsBridge.spoolRetry(sid, targetSpoolId, boundMeetingId);
            spool = spool.filter((item) => item.id !== targetSpoolId);
            spoolItems.set(spool);
          } catch {
            // Keep safely in offline spool for manual retry.
          }
        }

        // 2) Sync transcript segments & mark meeting completed on server.
        try {
          const currentSegs = segments();
          if (currentSegs.length > 0) {
            await apiClient.upsertMeetingSegments(boundMeetingId, {
              segments: mapLocalSegmentsToUpsert(currentSegs),
              replace: true,
            });
          }
          const updated = await apiClient.updateMeeting(boundMeetingId, {
            status: "completed",
            audio_duration_ms: finalSec * 1000,
            ended_at: new Date().toISOString(),
          });
          serverMeetings.update((list) =>
            list.map((m) => (m.id === updated.meeting.id ? updated.meeting : m)),
          );
          syncedToServer = true;
          serverOnline.set(true);
        } catch {
          serverOnline.set(false);
        }
      }

      pushToast({
        title: isZh()
          ? syncedToServer
            ? "录音已停止并同步至服务端会议"
            : "录音已停止并落盘至离线队列"
          : syncedToServer
            ? "Recording stopped and synced to server meeting"
            : "Recording stopped and saved to offline spool",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "停止录音失败" : "Failed to stop recording",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleAddManualSegment = (speaker: string, text: string) => {
    const list = segments();
    const idx = list.reduce((max, s) => Math.max(max, s.index), -1) + 1;
    const startMs = recording() ? currentElapsedMs() : idx * 12_000;
    const nextSeg: TranscriptSegment = {
      segmentId: `seg-${idx + 1}`,
      index: idx,
      startMs,
      endMs: startMs + 10_000,
      channel: captureMode() === "system_and_mic" ? "dual_lr" : "mic",
      speakerLabel: speaker || (isZh() ? "主持人" : "Host"),
      text,
      confidence: 1,
    };
    segments.update((cur) => [...cur, nextSeg]);
  };

  const handleRenameSpeaker = async (fromLabel: string, toLabel: string) => {
    const rawFrom = fromLabel === "__unnamed__" ? "" : fromLabel.trim();
    const trimmedTo = toLabel.trim();
    if (!trimmedTo || rawFrom === trimmedTo) return;
    renamingSpeaker.set(true);
    try {
      // Update local session segments immediately (PIPL compliant: current meeting only).
      segments.update((list) =>
        list.map((seg) =>
          (seg.speakerLabel?.trim() ?? "") === rawFrom ? { ...seg, speakerLabel: trimmedTo } : seg,
        ),
      );
      const mid = activeMeetingId();
      if (mid) {
        await apiClient.renameMeetingSpeaker(mid, {
          from_label: rawFrom,
          to_label: trimmedTo,
        });
      }
      const displayFrom = rawFrom || (isZh() ? "未命名发言人" : "Unnamed Speaker");
      pushToast({
        title: isZh()
          ? `已将本次会议发言人「${displayFrom}」重命名为「${trimmedTo}」`
          : `Renamed speaker "${displayFrom}" to "${trimmedTo}" for this meeting`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "发言人已更新（服务端同步失败）" : "Speaker updated locally (server sync failed)",
        description: err instanceof Error ? err.message : String(err),
        severity: "warning",
      });
    } finally {
      renamingSpeaker.set(false);
    }
  };

  const handleExportTranscript = async () => {
    try {
      const exported = await meetingsBridge.exportTranscript({
        sessionId: activeMeetingId() || sessionId(),
        title: title().trim() || "Meeting Recording",
        consentMode: consentMode(),
        segments: segments(),
      });
      const copied = await copyTextToClipboardSafe(exported.markdown);
      const descParts: string[] = [];
      if (exported.filePath) {
        descParts.push(
          isZh() ? `已保存至：${exported.filePath}` : `Saved to: ${exported.filePath}`,
        );
      }
      if (copied) {
        descParts.push(isZh() ? "Markdown 已复制到剪贴板" : "Markdown copied to clipboard");
      }
      pushToast({
        title: isZh()
          ? `已导出听写稿（${exported.segmentCount} 段）`
          : `Exported transcript (${exported.segmentCount} segments)`,
        description: descParts.join(" · ") || undefined,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "导出失败" : "Export failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleGenerateMinutes = async () => {
    generating.set(true);
    resetDispatchState();
    try {
      const spaceSlug = activeSpace().slug || activeSpaceId();
      const mid = activeMeetingId();
      if (mid) {
        try {
          const currentSegs = segments();
          if (currentSegs.length > 0) {
            await apiClient.upsertMeetingSegments(mid, {
              segments: mapLocalSegmentsToUpsert(currentSegs),
              replace: true,
            });
          }
          const resp = await apiClient.generateMeetingMinutes(mid, {
            template: minutesTemplate(),
            create_action_items: true,
            sync_memory: false,
          });
          const payload = buildMinutesFromServerResponse(
            resp,
            spaceSlug,
            consentMode(),
            minutesTemplate(),
          );
          minutes.set(payload);
          serverMeetings.update((list) =>
            list.map((m) => (m.id === resp.detail.meeting.id ? resp.detail.meeting : m)),
          );
          serverOnline.set(true);
          pushToast({
            title: isZh()
              ? payload.generationMode === "llm"
                ? "AI Gateway 已生成结构化会议纪要"
                : "已通过服务端规则降级生成纪要"
              : payload.generationMode === "llm"
                ? "Structured minutes generated via AI Gateway LLM"
                : "Minutes generated via server heuristic fallback",
            severity: "success",
          });
          return;
        } catch {
          serverOnline.set(false);
          // Graceful offline fallback below.
        }
      }

      const payload = await meetingsBridge.buildMinutesPayload({
        sessionId: mid || sessionId(),
        title: title().trim() || "Meeting Recording",
        spaceSlug,
        consentMode: consentMode(),
        enableCrossMeetingVoiceprint: false,
        segments: segments(),
      });
      minutes.set({
        ...payload,
        meetingId: mid,
        generationMode: "local_offline",
        template: minutesTemplate(),
      });
      pushToast({
        title: isZh() ? "结构化会议纪要已生成（本机离线模式）" : "Structured meeting minutes generated (local offline)",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "生成纪要失败" : "Failed to generate minutes",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      generating.set(false);
    }
  };

  const handleSaveAsPage = async () => {
    const m = minutes();
    if (!m || savingPage() || savedPageId()) return;
    savingPage.set(true);
    try {
      const node = await apiClient.createKbNode(activeSpaceId(), {
        title: m.pagePayload.title,
        kind: "page",
        content_markdown: m.pagePayload.markdown,
      });
      savedPageId.set(node.id);
      pushToast({
        title: isZh() ? "已保存为 Space Page" : "Saved as Space Page",
        description: node.title,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "保存 Space Page 失败" : "Failed to save Space Page",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingPage.set(false);
    }
  };

  const handleWriteToTable = async () => {
    const m = minutes();
    if (!m || m.actionItems.length === 0 || savingTable() || savedTableCount() > 0) return;
    savingTable.set(true);
    try {
      const spaceId = activeSpaceId();
      const { tables } = await apiClient.listTables(spaceId).catch(() => ({ tables: [] }));
      // Strict slug match only: prevents accidentally polluting unrelated user tables.
      let targetTable = tables.find((tbl) => tbl.slug === "meeting_action_items");
      if (!targetTable) {
        targetTable = await apiClient.createTable(spaceId, {
          name: isZh() ? "会议待办清单" : "Meeting Action Items",
          description: isZh()
            ? "由会议纪要自动抽取的待办事项 (slug: meeting_action_items)"
            : "Action items extracted from meetings (slug: meeting_action_items)",
          fields: [
            { key: "title", name: isZh() ? "待办事项" : "Task", field_type: "text" },
            { key: "owner", name: isZh() ? "负责人" : "Owner", field_type: "text" },
            { key: "priority", name: isZh() ? "优先级" : "Priority", field_type: "select" },
            { key: "status", name: isZh() ? "状态" : "Status", field_type: "select" },
            { key: "meetingTitle", name: isZh() ? "来源会议" : "Meeting", field_type: "text" },
          ],
        });
      }
      let written = 0;
      for (const row of m.tableRows) {
        await apiClient.createTableRecord(targetTable.id, { data: row });
        written += 1;
      }
      savedTableCount.set(written);
      pushToast({
        title: isZh() ? `已将 ${written} 条待办写入多维表` : `Wrote ${written} action items to Space Table`,
        description: targetTable.name,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "写入 Space Table 失败" : "Failed to write to Space Table",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingTable.set(false);
    }
  };

  const handleDistillToMemory = async () => {
    const m = minutes();
    if (!m || m.memoryProposals.length === 0 || savingMemory() || savedMemoryCount() > 0) return;
    savingMemory.set(true);
    try {
      const spaceId = activeSpaceId();
      const canonicalId = activeMeetingId() || m.meetingId || m.sessionId;
      let saved = 0;
      for (const prop of m.memoryProposals) {
        await apiClient.createMemory(spaceId, {
          kind: "decision",
          content: prop.content,
          source_uri: `fdb://${spaceId}/meetings/${encodeURIComponent(canonicalId)}`,
          source_label: m.title,
          tags: ["meeting", "decision"],
        });
        saved += 1;
      }
      savedMemoryCount.set(saved);
      pushToast({
        title: isZh() ? `已沉淀 ${saved} 条关键决策至 MemoryHub` : `Distilled ${saved} decisions to MemoryHub`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "沉淀至 MemoryHub 失败" : "Failed to distill to MemoryHub",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingMemory.set(false);
    }
  };

  const handleRetrySpool = async (id: string) => {
    const sid = activeServerId() || "local";
    const item = spoolItems().find((x) => x.id === id);
    try {
      await meetingsBridge.spoolRetry(sid, id, item?.meetingId ?? activeMeetingId());
      spoolItems.update((list) => list.filter((entry) => entry.id !== id));
      pushToast({ title: isZh() ? "离线音频已重试上传" : "Spooled audio uploaded", severity: "success" });
    } catch (err) {
      pushToast({
        title: isZh() ? "上传失败" : "Upload failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleDeleteSpool = async (id: string) => {
    const sid = activeServerId() || "local";
    try {
      await meetingsBridge.spoolDelete(sid, id);
      spoolItems.update((list) => list.filter((item) => item.id !== id));
      pushToast({ title: isZh() ? "已删除离线音频" : "Spooled audio deleted", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: isZh() ? "删除失败" : "Delete failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  return (
    <Scroll testID="meetings-view" class="flex-1 bg-background" contentClass="px-8 py-6 gap-5">
      {/* Header */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2.5">
          <Text class="text-2xl font-semibold text-foreground">
            {isZh() ? "会议录音与纪要" : "Meetings & Minutes"}
          </Text>
          <ToneBadge
            label={
              serverOnline()
                ? isZh()
                  ? "服务端 SSOT 已连接"
                  : "Server SSOT Synced"
                : isZh()
                  ? "离线本机模式"
                  : "Offline Local Mode"
            }
            tone={serverOnline() ? "success" : "warning"}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <ToneButton
            testID="meetings-new-btn"
            variant="secondary"
            size="sm"
            disabled={recording()}
            label={isZh() ? "新建会议" : "New Meeting"}
            onPress={handleNewMeeting}
          />
          <ToneButton
            testID="meetings-refresh-btn"
            variant="ghost"
            size="sm"
            disabled={loadingMeetings()}
            label={isZh() ? "刷新列表" : "Refresh"}
            onPress={() => void loadServerMeetings()}
          />
        </View>
      </View>

      {/* PIPL Compliance Notice Banner */}
      <View
        testID="meetings-pipl-banner"
        class="flex-row items-center gap-2.5 rounded-[12px] bg-cobalt/10 border border-cobalt/25 px-3.5 py-2.5"
      >
        <ToneIcon name="shield" size={16} class="tint-cobalt shrink-0" />
        <Text class="flex-1 text-xs text-foreground">{complianceText()}</Text>
      </View>

      {/* Non-intrusive Tencent Meeting Detection Banner (Manual Start ONLY — NEVER Auto-Records) */}
      <If when={detectedMeeting() !== null}>
        <View
          testID="meetings-detected-banner"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-cobalt/12 border border-cobalt/35 px-3.5 py-2.5"
        >
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-xs font-semibold text-foreground">
              {isZh()
                ? `检测到正在进行中的 ${detectedMeeting()!.appName}（绝不自动偷录）`
                : `Active ${detectedMeeting()!.appName} session detected (never auto-records)`}
            </Text>
            <Text class="text-xs text-ink-secondary">
              {isZh()
                ? "确认已告知参会人后，可手动点击右侧按钮以合规双轨模式立即开录。"
                : "After informing participants, click to explicitly start compliant dual-track recording."}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <ToneButton
              testID="meetings-detected-start-btn"
              variant="primary"
              size="sm"
              label={isZh() ? "立即开录" : "Start Recording"}
              onPress={() => void handleStartFromDetectedMeeting()}
            />
            <ToneButton
              testID="meetings-detected-dismiss-btn"
              variant="ghost"
              size="sm"
              label={isZh() ? "忽略" : "Dismiss"}
              onPress={() => detectedMeeting.set(null)}
            />
          </View>
        </View>
      </If>

      {/* macOS TCC Permission Suspected Alert */}
      <If when={tccWarning()}>
        <View
          testID="meetings-tcc-warning"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-warning/15 border border-warning/35 px-3.5 py-2.5"
        >
          <Text class="flex-1 text-xs text-foreground">
            {isZh()
              ? "检测到持续静音：可能缺少 macOS 麦克风或「系统音频录制」权限，请在 系统设置 -> 隐私与安全性 中授权 FDBase。"
              : "Continuous silence detected: macOS Microphone or System Audio Recording permission may be missing in System Settings -> Privacy & Security."}
          </Text>
          <ToneButton
            testID="meetings-tcc-dismiss-btn"
            variant="ghost"
            size="sm"
            label={isZh() ? "知道了" : "Dismiss"}
            onPress={() => tccWarning.set(false)}
          />
        </View>
      </If>

      {/* Dual-Track CoreAudio Tap Fallback Notice */}
      <If when={Boolean(tapFallbackReason())}>
        <View
          testID="meetings-tap-fallback-banner"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-warning/10 border border-warning/30 px-3.5 py-2.5"
        >
          <Text class="flex-1 text-xs text-foreground">
            {isZh()
              ? `系统音频采集不可用（${tapFallbackReason()}），已自动回退至单麦克风录音模式。`
              : `System audio tap unavailable (${tapFallbackReason()}); automatically fell back to mic-only capture.`}
          </Text>
          <ToneButton
            testID="meetings-tap-fallback-dismiss-btn"
            variant="ghost"
            size="sm"
            label={isZh() ? "关闭" : "Dismiss"}
            onPress={() => tapFallbackReason.set(null)}
          />
        </View>
      </If>

      {/* Quota Cap or Runtime Capture Error Banner */}
      <If when={Boolean(captureError())}>
        <View
          testID="meetings-error-banner"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-destructive/10 border border-destructive/30 px-3.5 py-2.5"
        >
          <Text class="flex-1 text-xs text-foreground">
            {captureError()!.toLowerCase().includes("quota")
              ? isZh()
                ? `本机离线音频配额已满：${captureError()}。请先上传或清理离线队列后再继续录音。`
                : `Local audio spool quota reached: ${captureError()}. Upload or clear spool items first.`
              : captureError()!}
          </Text>
          <ToneButton
            testID="meetings-error-dismiss-btn"
            variant="ghost"
            size="sm"
            label={isZh() ? "关闭" : "Dismiss"}
            onPress={() => captureError.set(null)}
          />
        </View>
      </If>

      {/* Space Meetings History & Switcher Strip (Server SSOT) */}
      <View
        testID="meetings-server-list"
        style={G2}
        class="rounded-[16px] bg-surface border border-border p-3.5 gap-2.5"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-sm font-semibold text-foreground">
            {isZh() ? "空间会议列表" : "Space Meetings"}
          </Text>
          <ToneBadge label={String(serverMeetings().length)} tone="neutral" />
        </View>
        <If
          when={serverMeetings().length > 0}
          else={
            <Text class="text-xs text-ink-tertiary">
              {serverOnline()
                ? isZh()
                  ? "当前空间暂无历史会议，点击「一键开录」即可自动创建并同步。"
                  : "No meetings in this space yet. Start recording to create and sync automatically."
                : isZh()
                  ? "当前处于离线模式，录音与听写将暂存本机，联网后可随时同步。"
                  : "Currently offline; recordings and transcripts stay local until connected."}
            </Text>
          }
        >
          <View class="flex-row items-center gap-2 flex-wrap">
            <Each of={serverMeetings()} key={(m) => m.id}>
              {(meeting) => {
                const isSelected = () => activeMeetingId() === meeting().id;
                return (
                  <Button
                    testID={`meetings-history-item-${meeting().id}`}
                    onPress={() => void handleSelectServerMeeting(meeting().id)}
                    class={`rounded-[10px] border px-3 py-2 flex-row items-center gap-2 ${
                      isSelected()
                        ? "bg-cobalt/10 border-cobalt/40"
                        : "bg-background border-border hover:bg-tint-field"
                    }`}
                  >
                    <Text class="text-xs font-medium text-foreground max-w-[180px] truncate">
                      {meeting().title}
                    </Text>
                    <ToneBadge
                      label={formatMeetingStatusLabel(meeting().status, isZh())}
                      tone={meetingStatusTone(meeting().status)}
                    />
                    <If when={(meeting().audio_duration_ms ?? 0) > 0}>
                      <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                        {formatDurationSec(Math.floor((meeting().audio_duration_ms ?? 0) / 1000))}
                      </Text>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      {/* Recorder Control Bar */}
      <MeetingRecorderBar
        title={title}
        onTitleChange={(val) => title.set(val)}
        captureMode={captureMode}
        onCaptureModeChange={(mode) => captureMode.set(mode)}
        consentMode={consentMode}
        onConsentModeChange={(mode) => consentMode.set(mode)}
        recording={recording}
        paused={paused}
        busy={busy}
        durationSec={durationSec}
        levelDb={levelDb}
        devices={devices}
        selectedDeviceId={selectedDeviceId}
        onSelectDevice={(id) => selectedDeviceId.set(id)}
        speechAvailable={speechAvailable}
        speechEnabled={speechEnabled}
        speechActive={speechActive}
        speechBackend={speechBackend}
        onToggleSpeech={(enabled) => speechEnabled.set(enabled)}
        flacChunkCount={flacChunkCount}
        flacChunkBytes={flacChunkBytes}
        onStart={() => void handleStart()}
        onPause={() => void handlePause()}
        onResume={() => void handleResume()}
        onStop={() => void handleStop()}
      />

      {/* Split Workspace: Transcript Segments (left) + Structured Minutes Dispatch (right) */}
      <View class="flex-row items-start gap-4">
        <TranscriptSegmentsPane
          segments={segments}
          partialTranscript={partialTranscript}
          spoolItems={spoolItems}
          renamingSpeaker={renamingSpeaker}
          onAddManualSegment={handleAddManualSegment}
          onRenameSpeaker={(fromLabel, toLabel) => void handleRenameSpeaker(fromLabel, toLabel)}
          onExportTranscript={() => void handleExportTranscript()}
          onRetrySpool={(id) => void handleRetrySpool(id)}
          onDeleteSpool={(id) => void handleDeleteSpool(id)}
        />
        <MinutesDispatchPanel
          minutes={minutes}
          template={minutesTemplate}
          onTemplateChange={(tpl) => minutesTemplate.set(tpl)}
          generating={generating}
          savingPage={savingPage}
          savingTable={savingTable}
          savingMemory={savingMemory}
          savedPageId={savedPageId}
          savedTableCount={savedTableCount}
          savedMemoryCount={savedMemoryCount}
          hasSegments={() => segments().length > 0}
          onGenerateMinutes={() => void handleGenerateMinutes()}
          onSaveAsPage={() => void handleSaveAsPage()}
          onWriteToTable={() => void handleWriteToTable()}
          onDistillToMemory={() => void handleDistillToMemory()}
          onOpenPage={(pageId) => navigate("workspace", { pageId })}
          onOpenTables={() => navigate("tables")}
          onOpenMemory={() => navigate("memory")}
        />
      </View>
    </Scroll>
  );
}

export default MeetingsView;
