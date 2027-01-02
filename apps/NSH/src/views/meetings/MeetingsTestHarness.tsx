/**
 * Headless test harness mounting MeetingsView with mocked meetingsBridge & event emitter
 * so tests can verify real-time dBFS telemetry, elapsed timer, macOS Speech dictation,
 * FLAC chunk telemetry, compliance alerts, server SSOT sync, speaker rename, and export.
 */
import { type JSX, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { activeRoute, activeSpaceId } from "../../lib/store";
import type { EdgeEventEnvelope } from "../../lib/types";
import { ToneToastHost } from "../../ui";
import { MeetingsView } from "../MeetingsView";
import { buildStructuredMinutesLocal, setMeetingsBridgeForTest } from "./meetingsBridge";

let eventListener: ((ev: EdgeEventEnvelope) => void) | null = null;
const lastStartLog = signal("start:none");
const lastSpoolRetryLog = signal("retry:none");
const speechCallLog = signal("speech:0/0");
let speechStarts = 0;
let speechStops = 0;

function emitMockEvent(event_type: string, payload: Record<string, unknown>): void {
  eventListener?.({
    seq: Date.now(),
    event_type,
    ts_ms: Date.now(),
    payload,
  });
}

setMeetingsBridgeForTest({
  listDevices: async () => [
    {
      id: "mic-1",
      name: "MacBook Pro Microphone",
      kind: "mic",
      isDefault: true,
      channels: 1,
      sampleRate: 16000,
    },
    {
      id: "mic-usb",
      name: "Studio USB Mic",
      kind: "mic",
      isDefault: false,
      channels: 1,
      sampleRate: 48000,
    },
    {
      id: "sys-1",
      name: "System Loopback",
      kind: "system_loopback",
      isDefault: false,
      channels: 2,
      sampleRate: 16000,
    },
  ],
  status: async () => ({
    recording: false,
    paused: false,
    mode: null,
    consentMode: null,
    enableCrossMeetingVoiceprint: false,
    durationSec: 0,
    levelDb: -60,
    spoolPendingCount: 1,
  }),
  start: async (req) => {
    lastStartLog.set(
      `start:flac=${String(req.encodeFlac)}:dev=${req.deviceId ?? ""}:vp=${String(req.enableCrossMeetingVoiceprint)}:mid=${req.meetingId ?? ""}`,
    );
    return {
      recording: true,
      paused: false,
      mode: req.mode,
      consentMode: req.consentMode,
      enableCrossMeetingVoiceprint: false,
      durationSec: 0,
      levelDb: -24,
      spoolPendingCount: 1,
      sessionId: "cap-test-001",
      startedAtMs: Date.now() - 2500,
      meetingId: req.meetingId ?? null,
    };
  },
  pause: async () => ({
    recording: true,
    paused: true,
    mode: "system_and_mic",
    consentMode: "explicit_banner",
    enableCrossMeetingVoiceprint: false,
    durationSec: 4,
    levelDb: -60,
    spoolPendingCount: 1,
    sessionId: "cap-test-001",
  }),
  resume: async () => ({
    recording: true,
    paused: false,
    mode: "system_and_mic",
    consentMode: "explicit_banner",
    enableCrossMeetingVoiceprint: false,
    durationSec: 5,
    levelDb: -18,
    spoolPendingCount: 1,
    sessionId: "cap-test-001",
  }),
  stop: async () => ({
    recording: false,
    paused: false,
    mode: null,
    consentMode: null,
    enableCrossMeetingVoiceprint: false,
    durationSec: 12,
    levelDb: -60,
    spoolPendingCount: 1,
    sessionId: "cap-test-001",
    lastSpoolId: "spool-bound-1",
  }),
  exportTranscript: async (req) => {
    const segs = req.segments ?? [];
    const sid = req.sessionId ?? "cap-test-001";
    const md = `# ${req.title ?? "Meeting"}\n\n${segs.map((s) => `- ${s.speakerLabel ?? "Speaker"}: ${s.text}`).join("\n")}`;
    return {
      sessionId: sid,
      title: req.title ?? "Meeting",
      consentMode: req.consentMode ?? "explicit_banner",
      enableCrossMeetingVoiceprint: false,
      generatedAt: "2026-01-01T10:00:00Z",
      durationMs: 12_000,
      segmentCount: segs.length,
      segments: segs,
      markdown: md,
      filePath: `/tmp/fdbase/recordings/exports/${sid}.md`,
    };
  },
  buildMinutesPayload: async (req) => buildStructuredMinutesLocal(req),
  spoolList: async () => [
    {
      id: "spool-1",
      serverId: "local",
      title: "上周复盘录音.flac",
      sizeBytes: 245760,
      status: "pending",
      createdAt: "2026-01-01T09:00:00Z",
    },
    {
      id: "spool-bound-1",
      serverId: "local",
      title: "例会同步纪要.flac",
      meetingId: "mtg-live-001",
      sizeBytes: 122880,
      status: "pending",
      createdAt: "2026-01-01T10:00:00Z",
    },
  ],
  spoolRetry: async (_serverId, id, meetingId) => {
    lastSpoolRetryLog.set(`retry:${id}:mid=${meetingId ?? ""}`);
  },
  spoolDelete: async () => undefined,
  speechDictationStatus: async () => ({
    available: true,
    active: false,
    generation: 0,
    backend: "speech_analyzer",
    locale: "zh-Hans",
    transcript: "",
    helperPath: "/mock/fdbase-speech-macos",
  }),
  speechDictationStart: async () => {
    speechStarts += 1;
    speechCallLog.set(`speech:${speechStarts}/${speechStops}`);
    return {
      available: true,
      active: true,
      generation: speechStarts,
      backend: "speech_analyzer",
      locale: "zh-Hans",
      transcript: "",
      helperPath: "/mock/fdbase-speech-macos",
    };
  },
  speechDictationStop: async () => {
    speechStops += 1;
    speechCallLog.set(`speech:${speechStarts}/${speechStops}`);
    return {
      available: true,
      active: false,
      generation: speechStarts,
      backend: "speech_analyzer",
      locale: "zh-Hans",
      transcript: "",
      helperPath: "/mock/fdbase-speech-macos",
    };
  },
  speechDictationCancel: async () => ({
    available: true,
    active: false,
    generation: speechStarts + 1,
    backend: "speech_analyzer",
    locale: "zh-Hans",
    transcript: "",
    helperPath: "/mock/fdbase-speech-macos",
  }),
  onEvent: (listener) => {
    eventListener = listener;
    return () => {
      if (eventListener === listener) eventListener = null;
    };
  },
});

function MeetingsTestHarness(): JSX.Element {
  activeSpaceId.set("11111111-1111-4111-8111-111111111111");
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-2 px-2 py-1 flex-wrap">
        <Text testID="meetings-harness-route" class="text-xs text-ink-tertiary">
          {`route:${activeRoute()}`}
        </Text>
        <Text testID="meetings-harness-start-log" class="text-xs text-ink-tertiary">
          {lastStartLog()}
        </Text>
        <Text testID="meetings-harness-retry-log" class="text-xs text-ink-tertiary">
          {lastSpoolRetryLog()}
        </Text>
        <Text testID="meetings-harness-speech-log" class="text-xs text-ink-tertiary">
          {speechCallLog()}
        </Text>
        <Button
          testID="harness-emit-rms-level"
          onPress={() =>
            emitMockEvent("audio_level", {
              rmsDbfs: -12,
              tccPermissionSuspected: false,
            })
          }
        >
          <Text class="text-base">emit-rms</Text>
        </Button>
        <Button
          testID="harness-emit-flac-chunk"
          onPress={() =>
            emitMockEvent("audio_segment_ready", {
              segmentSeq: 0,
              sizeBytes: 51200,
              durationMs: 30000,
            })
          }
        >
          <Text class="text-base">emit-chunk</Text>
        </Button>
        <Button
          testID="harness-emit-speech-partial"
          onPress={() =>
            emitMockEvent("speech_dictation_partial", {
              text: "正在讨论下季度发布排期...",
            })
          }
        >
          <Text class="text-base">emit-partial</Text>
        </Button>
        <Button
          testID="harness-emit-speech-final"
          onPress={() =>
            emitMockEvent("speech_dictation_final", {
              text: "最终决定：下季度采用 FLAC 无损录音并接入 AI Gateway 纪要。",
            })
          }
        >
          <Text class="text-base">emit-final</Text>
        </Button>
        <Button
          testID="harness-emit-meeting-detected"
          onPress={() =>
            emitMockEvent("meeting_detected", {
              appId: "tencent_meeting",
              appName: "腾讯会议",
              processId: 4321,
              bundleOrExe: "com.tencent.meeting",
              audioActive: true,
              autoRecordStarted: false,
            })
          }
        >
          <Text class="text-base">emit-detect</Text>
        </Button>
        <Button
          testID="harness-emit-alerts"
          onPress={() =>
            emitMockEvent("audio_recording_state", {
              active: true,
              paused: false,
              tccPermissionSuspected: true,
              tapFallbackReason: "tap_unavailable",
              error: "per-session audio spool quota (150 MiB) reached",
            })
          }
        >
          <Text class="text-base">emit-alerts</Text>
        </Button>
      </View>
      <MeetingsView />
      <ToneToastHost />
    </View>
  );
}

mount(MeetingsTestHarness);
