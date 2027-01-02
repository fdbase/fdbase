/**
 * MeetingDockBar — Granola/Hyprnote-inspired floating bottom lifecycle capsule (shown in detail view).
 * - Idle: compact [ ● Start Recording ] + subtle mode summary + [ ⚙ ] shared settings popover.
 * - Recording / Paused: breathing live dot + elapsed timer + smooth 5-bar mini audio meter +
 *   Pause/Resume + Stop & Sync.
 */
import { cleanup, createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioDevice } from "../../lib/types";
import {
  createRestrainedBreathMotion,
  G2,
  isWindowActiveForMotion,
  MOTION,
  resolveMotionStyle,
  ToneButton,
  ToneIcon,
  ToneTooltip,
} from "../../ui";
import {
  type CaptureMode,
  formatDurationSec,
  levelDbToPercent,
} from "./meetingsBridge";
import { resolveSelectedDeviceSummary } from "./audioPrefs";
import { MeetingSettingsPopover } from "./MeetingSettingsPopover";

export interface MeetingDockBarProps {
  captureMode: () => CaptureMode;
  onCaptureModeChange: (mode: CaptureMode) => void;
  recording: () => boolean;
  paused: () => boolean;
  busy: () => boolean;
  durationSec: () => number;
  levelDb: () => number;
  devices: () => AudioDevice[];
  selectedDeviceId: () => string;
  onSelectDevice: (deviceId: string) => void;
  speechAvailable: () => boolean;
  speechEnabled: () => boolean;
  speechActive: () => boolean;
  onToggleSpeech: (enabled: boolean) => void;
  onOpenAudioSettings: () => void;
  flacChunkCount: () => number;
  flacChunkBytes: () => number;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}

function formatChunkBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const METER_WEIGHTS = [0.45, 0.8, 1.0, 0.72, 0.5] as const;

export function MeetingDockBar(props: MeetingDockBarProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const levelPct = () => levelDbToPercent(props.levelDb());
  const recDotMotion = createMotion();

  effect(() => {
    if (props.recording() && !props.paused() && !reduceMotion() && isWindowActiveForMotion()) {
      void recDotMotion.play(createRestrainedBreathMotion(1300));
    } else {
      recDotMotion.stop();
    }
  });

  cleanup(() => {
    recDotMotion.stop();
  });

  const modeIcon = () =>
    props.captureMode() === "system_and_mic" ? "audio-lines" : "mic";

  const deviceSummary = () =>
    resolveSelectedDeviceSummary(props.devices(), props.selectedDeviceId(), isZh());

  return (
    <View
      testID="meetings-dock-wrapper"
      style={{ pointerEvents: "box-none" }}
      class="absolute bottom-5 left-0 right-0 items-center px-6"
    >
      <View
        testID="meetings-recorder-bar"
        style={resolveMotionStyle(MOTION.springPanel)}
        class="rounded-full bg-panel border border-outline shadow-tone-m px-3 py-2 flex-row items-center gap-3"
      >
        <If
          when={props.recording()}
          else={
            <View class="flex-row items-center gap-2.5">
              <ToneButton
                testID="meetings-start-btn"
                variant="primary"
                size="sm"
                disabled={props.busy()}
                label={isZh() ? "开始录音" : "Start Recording"}
                onPress={() => props.onStart()}
              >
                <View class="h-2 w-2 rounded-full bg-destructive" />
              </ToneButton>
              <View class="flex-row items-center gap-1.5 pr-1">
                <ToneIcon name={modeIcon()} size={12} class="tint-cobalt shrink-0" />
                <ToneIcon name={deviceSummary().icon} size={12} class="tint-ink-tertiary shrink-0" />
                <Text style={{ numberOfLines: 1 }} class="max-w-[128px] text-sm text-ink-tertiary truncate">
                  {deviceSummary().name}
                </Text>
                <If when={props.speechAvailable() && props.speechEnabled()}>
                  <ToneIcon name="sparkles" size={11} class="tint-cobalt shrink-0" />
                </If>
              </View>
            </View>
          }
        >
          <View class="flex-row items-center gap-3">
            <View class="flex-row items-center gap-2 pl-1">
              <View
                style={recDotMotion.style}
                class={`h-2 w-2 rounded-full ${props.paused() ? "bg-warning" : "bg-destructive"}`}
              />
              <Text testID="meetings-duration-readout" class="text-base font-mono font-semibold text-foreground tabular-nums">
                {formatDurationSec(props.durationSec())}
              </Text>
            </View>

            <View testID="meetings-level-bar" class="flex-row items-center gap-0.5 h-5 px-1">
              {METER_WEIGHTS.map((weight) => {
                const barScaleY = () =>
                  props.paused() ? 0.22 : Math.max(0.22, Math.min(1, 0.22 + (levelPct() / 100) * 0.78 * weight));
                const barColor = () =>
                  props.paused() ? "bg-ink-tertiary/40" : levelPct() > 80 ? "bg-destructive" : levelPct() > 45 ? "bg-cobalt" : "bg-added";
                return (
                  <View
                    style={resolveMotionStyle({
                      height: 18,
                      transform: [{ scaleY: barScaleY() }],
                      transitionProperty: "transform, background-color",
                      transitionDuration: 90,
                      transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
                    })}
                    class={`w-[3px] rounded-full ${barColor()}`}
                  />
                );
              })}
            </View>

            <If when={props.flacChunkCount() > 0}>
              <Text testID="meetings-flac-chunks-readout" class="text-xs font-mono text-ink-tertiary tabular-nums">
                {isZh()
                  ? `已落盘 ${props.flacChunkCount()} 分片 · ${formatChunkBytes(props.flacChunkBytes())}`
                  : `${props.flacChunkCount()} FLAC · ${formatChunkBytes(props.flacChunkBytes())}`}
              </Text>
            </If>

            <View class="h-4 w-[1px] bg-border" />

            <View class="flex-row items-center gap-1.5">
              <If
                when={props.paused()}
                else={<ToneButton testID="meetings-pause-btn" variant="secondary" size="sm" disabled={props.busy()} label={isZh() ? "暂停" : "Pause"} onPress={() => props.onPause()} />}
              >
                <ToneButton testID="meetings-resume-btn" variant="primary" size="sm" disabled={props.busy()} label={isZh() ? "继续" : "Resume"} onPress={() => props.onResume()} />
              </If>
              <ToneButton testID="meetings-stop-btn" variant="danger" size="sm" disabled={props.busy()} label={isZh() ? "结束并同步" : "Stop & Sync"} onPress={() => props.onStop()} />
            </View>
          </View>
        </If>

        <MeetingSettingsPopover
          captureMode={props.captureMode}
          onCaptureModeChange={props.onCaptureModeChange}
          recording={props.recording}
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
          align="end"
          trigger={
            <Button
              testID="meetings-settings-trigger"
              accessibilityLabel={isZh() ? "音频设置" : "Audio settings"}
              tooltip={<ToneTooltip label={isZh() ? "音频设置" : "Audio"} />}
              style={resolveMotionStyle({ ...G2, ...MOTION.press })}
              class="h-7 w-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95]"
            >
              <ToneIcon name="sliders-horizontal" size={14} class="tint-ink-secondary" />
            </Button>
          }
        />
      </View>
    </View>
  );
}
