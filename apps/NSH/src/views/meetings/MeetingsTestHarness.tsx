/**
 * Headless test harness mounting MeetingsView with mocked meetingsBridge & native audio bridge.
 */
import { type JSX, mount, Text, View } from "nsh";
import { activeRoute, activeSpaceId } from "../../lib/store";
import { ToneToastHost } from "../../ui";
import { MeetingsView } from "../MeetingsView";
import { buildStructuredMinutesLocal, setMeetingsBridgeForTest } from "./meetingsBridge";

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
  start: async () => ({
    recording: true,
    paused: false,
    mode: "system_and_mic",
    consentMode: "explicit_banner",
    enableCrossMeetingVoiceprint: false,
    durationSec: 1,
    levelDb: -22,
    spoolPendingCount: 1,
    sessionId: "cap-test-001",
  }),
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
  }),
  buildMinutesPayload: async (req) => buildStructuredMinutesLocal(req),
  spoolList: async () => [
    {
      id: "spool-1",
      serverId: "local",
      title: "上周复盘录音.wav",
      sizeBytes: 245760,
      status: "pending",
      createdAt: "2026-01-01T09:00:00Z",
    },
  ],
  spoolRetry: async () => undefined,
  spoolDelete: async () => undefined,
  onEvent: () => () => {},
});

function MeetingsTestHarness(): JSX.Element {
  activeSpaceId.set("default");
  return (
    <View class="flex-1 bg-background">
      <Text testID="meetings-harness-route" class="text-xs text-ink-tertiary px-2">
        {`route:${activeRoute()}`}
      </Text>
      <MeetingsView />
      <ToneToastHost />
    </View>
  );
}

mount(MeetingsTestHarness);
