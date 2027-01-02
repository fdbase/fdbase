import { cleanup, signal } from "nsh";
import { apiClient } from "../../lib/api";
import { resolvedLocale } from "../../lib/i18n";
import {
  activeRecording,
  activeServerId,
  activeSpace,
  activeSpaceId,
  pushToast,
  recordingSeconds,
} from "../../lib/store";
import type {
  AudioDevice,
  AudioSpoolItem,
  MeetingMinutesTemplate,
  MeetingSummary,
} from "../../lib/types";
import type { DetectedMeetingAlert } from "./MeetingAlertsStrip";
import { createMeetingsAudioPrefs, loadStoredAudioPrefs } from "./audioPrefs";
import { createMeetingsActions } from "./meetingsActions";
import {
  type CaptureMode,
  type ConsentMode,
  mapConsentToServer,
  mapLocalSegmentsToUpsert,
  meetingsBridge,
  type StructuredMeetingMinutesPayload,
  type TranscriptSegment,
} from "./meetingsBridge";
import { bindMeetingsBridgeEvents } from "./meetingsEventHandler";

export function useMeetingsController() {
  const isZh = () => resolvedLocale() === "zh-CN";

  const serverMeetings = signal<MeetingSummary[]>([]);
  const loadingMeetings = signal(false);
  const serverOnline = signal(true);
  const activeMeetingId = signal<string | null>(null);

  const title = signal(isZh() ? "例会同步纪要" : "Team Sync Meeting");
  const {
    captureMode,
    setCaptureMode,
    consentMode,
    setConsentMode,
    selectedDeviceId,
    setSelectedDeviceId,
    applyStoredPrefs,
  } = createMeetingsAudioPrefs();
  const recording = signal(false);
  const paused = signal(false);
  const busy = signal(false);
  const importing = signal(false);
  const durationSec = signal(0);
  const levelDb = signal(-60);
  const sessionId = signal<string>(`cap-${Date.now()}`);
  const devices = signal<AudioDevice[]>([]);
  const spoolItems = signal<AudioSpoolItem[]>([]);
  const segments = signal<TranscriptSegment[]>([]);

  const tccWarning = signal(false);
  const tapFallbackReason = signal<string | null>(null);
  const captureError = signal<string | null>(null);
  const detectedMeeting = signal<DetectedMeetingAlert | null>(null);
  const flacChunkCount = signal(0);
  const flacChunkBytes = signal(0);

  const speechAvailable = signal(false);
  const speechEnabled = signal(false);
  const speechActive = signal(false);
  const speechBackend = signal("");
  const partialTranscript = signal("");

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
    const [prefs, devList, st, spool, speechSt] = await Promise.all([
      loadStoredAudioPrefs().catch(() => null),
      meetingsBridge.listDevices().catch(() => [] as AudioDevice[]),
      meetingsBridge.status().catch(() => null),
      meetingsBridge.spoolList(sid).catch(() => [] as AudioSpoolItem[]),
      meetingsBridge.speechDictationStatus().catch(() => null),
    ]);
    devices.set(devList);
    applyStoredPrefs(prefs, devList);
    spoolItems.set(spool);

    if (speechSt) {
      speechAvailable.set(Boolean(speechSt.available));
      speechActive.set(Boolean(speechSt.active));
      speechBackend.set(speechSt.backend || "");
      if (speechSt.available) speechEnabled.set(true);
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

  const stopEvents = bindMeetingsBridgeEvents({
    isZh,
    recording,
    paused,
    durationSec,
    levelDb,
    tccWarning,
    tapFallbackReason,
    captureError,
    detectedMeeting,
    flacChunkCount,
    flacChunkBytes,
    speechActive,
    partialTranscript,
    segments,
    captureMode,
    currentElapsedMs,
    getRunningSinceMs: () => runningSinceMs,
    setRunningSinceMs: (v) => {
      runningSinceMs = v;
    },
    setAccumulatedMs: (v) => {
      accumulatedMs = v;
    },
    getUtteranceStartMs: () => utteranceStartMs,
    setUtteranceStartMs: (v) => {
      utteranceStartMs = v;
    },
  });

  cleanup(() => {
    clearInterval(timerHandle);
    stopEvents();
    if (speechActive()) void meetingsBridge.speechDictationStop().catch(() => {});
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

  const startSpeechDictationBestEffort = async () => {
    if (!speechAvailable() || !speechEnabled()) return;
    try {
      const res = await meetingsBridge.speechDictationStart({ locale: isZh() ? "zh-Hans" : "en-US" });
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

      try {
        if (boundMeetingId) {
          const updated = await apiClient.updateMeeting(boundMeetingId, {
            title: meetingTitle,
            status: "in_progress",
            consent_mode: mapConsentToServer(consentMode()),
            started_at: new Date().toISOString(),
          });
          boundMeetingId = updated.meeting.id;
          serverMeetings.update((list) => list.map((m) => (m.id === updated.meeting.id ? updated.meeting : m)));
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
          serverMeetings.update((list) => [created.meeting, ...list.filter((m) => m.id !== created.meeting.id)]);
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
        const targetSpoolId =
          st.lastSpoolId || spool.find((item) => item.meetingId === boundMeetingId)?.id || null;
        if (targetSpoolId) {
          try {
            await meetingsBridge.spoolRetry(sid, targetSpoolId, boundMeetingId);
            spool = spool.filter((item) => item.id !== targetSpoolId);
            spoolItems.set(spool);
          } catch {
            // Keep safely in offline spool for manual retry.
          }
        }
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
          serverMeetings.update((list) => list.map((m) => (m.id === updated.meeting.id ? updated.meeting : m)));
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

  const actions = createMeetingsActions({
    isZh,
    recording,
    busy,
    importing,
    durationSec,
    partialTranscript,
    currentElapsedMs,
    setTimingState: (acc, since) => {
      accumulatedMs = acc;
      runningSinceMs = since;
    },
    captureMode,
    consentMode,
    title,
    sessionId,
    activeMeetingId,
    serverMeetings,
    serverOnline,
    segments,
    spoolItems,
    minutesTemplate,
    minutes,
    generating,
    renamingSpeaker,
    savingPage,
    savingTable,
    savingMemory,
    savedPageId,
    savedTableCount,
    savedMemoryCount,
    resetDispatchState,
  });

  return {
    isZh,
    serverMeetings,
    loadingMeetings,
    serverOnline,
    activeMeetingId,
    title,
    captureMode,
    setCaptureMode,
    consentMode,
    setConsentMode,
    selectedDeviceId,
    setSelectedDeviceId,
    recording,
    paused,
    busy,
    importing,
    durationSec,
    levelDb,
    devices,
    spoolItems,
    segments,
    tccWarning,
    tapFallbackReason,
    captureError,
    detectedMeeting,
    flacChunkCount,
    flacChunkBytes,
    speechAvailable,
    speechEnabled,
    speechActive,
    speechBackend,
    partialTranscript,
    minutesTemplate,
    minutes,
    generating,
    renamingSpeaker,
    savingPage,
    savingTable,
    savingMemory,
    savedPageId,
    savedTableCount,
    savedMemoryCount,
    complianceText,
    loadServerMeetings,
    handleNewMeeting,
    handleStart,
    handleStartFromDetectedMeeting,
    handlePause,
    handleResume,
    handleStop,
    ...actions,
  };
}
