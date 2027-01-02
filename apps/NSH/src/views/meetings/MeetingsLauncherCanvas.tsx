/**
 * MeetingsLauncherCanvas — Ultra-clean empty / launcher right canvas when no meeting is active.
 * Hides all detail chrome (no top toolbar clutter, no title box, no floating dock).
 * Centers "开一场会" + two tactile G² action cards ("开始录音" & "导入会议") with staggered
 * spring entrance animations, subtle live mic pulse ring, and an unobtrusive gear settings pill.
 */
import { cleanup, createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioDevice } from "../../lib/types";
import {
  G2,
  isWindowActiveForMotion,
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  ToneTooltip,
} from "../../ui";
import type { CaptureMode } from "./meetingsBridge";
import { resolveSelectedDeviceSummary } from "./audioPrefs";
import { MeetingSettingsPopover } from "./MeetingSettingsPopover";

export interface MeetingsLauncherCanvasProps {
  sidebarOpen: () => boolean;
  onToggleSidebar: () => void;
  busy: () => boolean;
  importing: () => boolean;
  captureMode: () => CaptureMode;
  onCaptureModeChange: (mode: CaptureMode) => void;
  levelDb: () => number;
  devices: () => AudioDevice[];
  selectedDeviceId: () => string;
  onSelectDevice: (deviceId: string) => void;
  speechAvailable: () => boolean;
  speechEnabled: () => boolean;
  speechActive: () => boolean;
  onToggleSpeech: (enabled: boolean) => void;
  onOpenAudioSettings: () => void;
  onStartRecording: () => void;
  onImportMeeting: () => void;
}

export function MeetingsLauncherCanvas(props: MeetingsLauncherCanvasProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  const titleEnter = createMotion();
  const cardLeftEnter = createMotion();
  const cardRightEnter = createMotion();
  const micPulseRing = createMotion();

  // Staggered spring entrance on mount
  effect(() => {
    if (reduceMotion()) return;
    void titleEnter.play({
      keyframes: { opacity: [0, 1], translateY: [10, 0] },
      duration: 260,
      easing: "easeOut",
    });
    void cardLeftEnter.play({
      keyframes: { opacity: [0, 1], translateY: [14, 0], scale: [0.97, 1] },
      duration: 300,
      delay: 45,
      easing: "easeOut",
    });
    void cardRightEnter.play({
      keyframes: { opacity: [0, 1], translateY: [14, 0], scale: [0.97, 1] },
      duration: 300,
      delay: 95,
      easing: "easeOut",
    });
  });

  // Restrained 30Hz ambient pulse ring on the primary "Start Recording" mic emblem
  effect(() => {
    if (!reduceMotion() && isWindowActiveForMotion()) {
      void micPulseRing.play({
        keyframes: {
          scale: [0.94, 1.24, 0.94],
          opacity: [0.35, 0.0, 0.35],
        },
        duration: 2600,
        easing: "easeInOut",
        iterations: "infinite",
        frameRate: 30,
      });
    } else {
      micPulseRing.stop();
    }
  });

  cleanup(() => {
    titleEnter.stop();
    cardLeftEnter.stop();
    cardRightEnter.stop();
    micPulseRing.stop();
  });

  const modeLabel = (): string =>
    props.captureMode() === "system_and_mic"
      ? (isZh() ? "双轨" : "Dual")
      : (isZh() ? "仅麦" : "Mic");

  const modeIcon = () =>
    props.captureMode() === "system_and_mic" ? "audio-lines" : "mic";

  const deviceSummary = () =>
    resolveSelectedDeviceSummary(props.devices(), props.selectedDeviceId(), isZh());

  return (
    <View testID="meetings-launcher-canvas" class="flex-1 bg-background relative">
      {/* Only show a minimal expand-sidebar button when left roster is collapsed */}
      <If when={!props.sidebarOpen()}>
        <View class="absolute top-3 left-3">
          <Button
            testID="meetings-sidebar-toggle"
            accessibilityLabel={isZh() ? "展开会议列表" : "Show meeting list"}
            tooltip={<ToneTooltip label={isZh() ? "展开列表" : "Show list"} />}
            style={resolveMotionStyle(MOTION.press)}
            class="h-8 w-8 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            onPress={() => props.onToggleSidebar()}
          >
            <ToneIcon name="panel-left" size={15} class="tint-ink-secondary" />
          </Button>
        </View>
      </If>

      {/* Centered Clean Action Launcher */}
      <View class="flex-1 items-center justify-center px-8 pb-10 gap-7">
        <View style={titleEnter.style} class="items-center">
          <Text class="text-2xl font-semibold text-foreground tracking-tight">
            {isZh() ? "开一场会" : "Start a Meeting"}
          </Text>
        </View>

        <View class="flex-row items-center justify-center gap-4 flex-wrap">
          {/* Card 1: Start Recording */}
          <View style={cardLeftEnter.style}>
            <Button
              testID="meetings-start-btn"
              disabled={props.busy() || props.importing()}
              style={resolveMotionStyle({
                ...G2,
                transitionProperty: "background-color, border-color, transform",
                transitionDuration: 150,
                transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
              })}
              class="w-[200px] h-[142px] rounded-[18px] bg-surface border border-border hover:bg-tint-field hover:border-outline active:scale-[0.97] items-center justify-center gap-3.5"
              onPress={() => props.onStartRecording()}
            >
              <View class="h-11 w-11 items-center justify-center relative">
                <View
                  style={micPulseRing.style}
                  class="absolute inset-0 rounded-full border border-cobalt/45 bg-cobalt/8"
                />
                <View
                  style={G2}
                  class="h-10 w-10 rounded-[12px] bg-tint-field items-center justify-center"
                >
                  <ToneIcon name="mic" size={19} class="tint-foreground" />
                </View>
              </View>
              <Text class="text-base font-medium text-foreground">
                {isZh() ? "开始录音" : "Start Recording"}
              </Text>
            </Button>
          </View>

          {/* Card 2: Import Audio / Meeting */}
          <View style={cardRightEnter.style}>
            <Button
              testID="meetings-import-btn"
              disabled={props.busy() || props.importing()}
              style={resolveMotionStyle({
                ...G2,
                transitionProperty: "background-color, border-color, transform",
                transitionDuration: 150,
                transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
              })}
              class="w-[200px] h-[142px] rounded-[18px] bg-surface border border-border hover:bg-tint-field hover:border-outline active:scale-[0.97] items-center justify-center gap-3.5"
              onPress={() => props.onImportMeeting()}
            >
              <View
                style={G2}
                class="h-10 w-10 rounded-[12px] bg-tint-field items-center justify-center"
              >
                <ToneIcon name="upload" size={18} class="tint-foreground" />
              </View>
              <Text class="text-base font-medium text-foreground">
                {props.importing()
                  ? (isZh() ? "导入中…" : "Importing…")
                  : (isZh() ? "导入会议" : "Import Audio")}
              </Text>
            </Button>
          </View>
        </View>

        {/* Icon-rich Recording Source Pill beneath the two action cards */}
        <MeetingSettingsPopover
          captureMode={props.captureMode}
          onCaptureModeChange={props.onCaptureModeChange}
          recording={() => false}
          levelDb={props.levelDb}
          devices={props.devices}
          selectedDeviceId={props.selectedDeviceId}
          onSelectDevice={props.onSelectDevice}
          speechAvailable={props.speechAvailable}
          speechEnabled={props.speechEnabled}
          speechActive={props.speechActive}
          onToggleSpeech={props.onToggleSpeech}
          onOpenAudioSettings={props.onOpenAudioSettings}
          placement="top"
          align="center"
          trigger={
            <Button
              testID="meetings-settings-trigger"
              accessibilityLabel={isZh() ? "音频设置" : "Audio settings"}
              style={resolveMotionStyle({
                ...G2,
                transitionProperty: "background-color, border-color, transform",
                transitionDuration: 130,
                transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
              })}
              class="rounded-full bg-surface/85 border border-border/80 px-3 py-1.5 hover:bg-tint-field hover:border-outline active:scale-[0.98] flex-row items-center gap-2"
            >
              <View class="flex-row items-center gap-1">
                <ToneIcon name={modeIcon()} size={13} class="tint-cobalt shrink-0" />
                <Text class="text-sm font-medium text-foreground">{modeLabel()}</Text>
              </View>
              <View class="h-1 w-1 rounded-full bg-outline shrink-0" />
              <View class="flex-row items-center gap-1 min-w-0">
                <ToneIcon name={deviceSummary().icon} size={13} class="tint-ink-secondary shrink-0" />
                <Text style={{ numberOfLines: 1 }} class="max-w-[168px] text-sm text-ink-secondary truncate">
                  {deviceSummary().name}
                </Text>
              </View>
              <If when={props.speechAvailable() && props.speechEnabled()}>
                <ToneIcon name="sparkles" size={12} class="tint-cobalt shrink-0" />
              </If>
              <ToneIcon name="chevron-down" size={11} class="tint-ink-tertiary shrink-0" />
            </Button>
          }
        />
      </View>
    </View>
  );
}
