/**
 * MeetingRecorderBar — PIPL-compliant one-click recording controls (Dual-Track / Mic-only),
 * Pause / Resume / Stop, elapsed timer, and real-time audio level meter.
 */
import { type JSX, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioDevice } from "../../lib/types";
import { G2, ToneBadge, ToneButton, ToneIcon, ToneInput, ToneSegmented } from "../../ui";
import {
  type CaptureMode,
  type ConsentMode,
  formatDurationSec,
  levelDbToPercent,
} from "./meetingsBridge";

export interface MeetingRecorderBarProps {
  title: () => string;
  onTitleChange: (val: string) => void;
  captureMode: () => CaptureMode;
  onCaptureModeChange: (mode: CaptureMode) => void;
  consentMode: () => ConsentMode;
  onConsentModeChange: (mode: ConsentMode) => void;
  recording: () => boolean;
  paused: () => boolean;
  busy: () => boolean;
  durationSec: () => number;
  levelDb: () => number;
  devices: () => AudioDevice[];
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}

export function MeetingRecorderBar(props: MeetingRecorderBarProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const levelPct = () => levelDbToPercent(props.levelDb());

  const captureOptions = () => [
    {
      value: "system_and_mic" as CaptureMode,
      label: isZh() ? "合规双轨（系统+麦）" : "Dual Track (Sys + Mic)",
      testID: "meetings-mode-dual",
    },
    {
      value: "mic" as CaptureMode,
      label: isZh() ? "仅麦克风" : "Mic Only",
      testID: "meetings-mode-mic",
    },
  ];

  const consentOptions = () => [
    {
      value: "explicit_banner" as ConsentMode,
      label: isZh() ? "显式横幅告知" : "Explicit Banner",
      testID: "meetings-consent-banner",
    },
    {
      value: "announced" as ConsentMode,
      label: isZh() ? "口头告知" : "Announced",
      testID: "meetings-consent-announced",
    },
    {
      value: "local_private" as ConsentMode,
      label: isZh() ? "本机私有" : "Local Private",
      testID: "meetings-consent-private",
    },
  ];

  return (
    <View
      testID="meetings-recorder-bar"
      style={G2}
      class="rounded-[16px] bg-surface border border-border p-4 gap-4"
    >
      {/* Top Row: Meeting Title + Status Badges + Primary Record Controls */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-1 min-w-[220px]">
          <ToneInput
            testID="meetings-title-input"
            value={props.title()}
            placeholder={isZh() ? "输入会议主题（如：Q1 架构评审同步）" : "Meeting title (e.g. Q1 Architecture Sync)"}
            onChange={(val) => props.onTitleChange(val)}
            prefix={<ToneIcon name="mic" size={14} class="tint-ink-tertiary" />}
          />
        </View>

        <View class="flex-row items-center gap-2 shrink-0">
          <ToneBadge
            label={
              props.recording()
                ? props.paused()
                  ? isZh()
                    ? "已暂停"
                    : "Paused"
                  : isZh()
                    ? "录音中"
                    : "Recording"
                : isZh()
                  ? "待命"
                  : "Ready"
            }
            tone={props.recording() ? (props.paused() ? "warning" : "danger") : "neutral"}
          />
          <Text
            testID="meetings-duration-readout"
            class="text-sm font-mono font-medium text-foreground tabular-nums px-1.5"
          >
            {formatDurationSec(props.durationSec())}
          </Text>

          <If
            when={props.recording()}
            else={
              <ToneButton
                testID="meetings-start-btn"
                variant="primary"
                size="sm"
                disabled={props.busy()}
                label={isZh() ? "一键开录" : "Start Recording"}
                onPress={() => props.onStart()}
              />
            }
          >
            <View class="flex-row items-center gap-2">
              <If
                when={props.paused()}
                else={
                  <ToneButton
                    testID="meetings-pause-btn"
                    variant="secondary"
                    size="sm"
                    disabled={props.busy()}
                    label={isZh() ? "暂停" : "Pause"}
                    onPress={() => props.onPause()}
                  />
                }
              >
                <ToneButton
                  testID="meetings-resume-btn"
                  variant="primary"
                  size="sm"
                  disabled={props.busy()}
                  label={isZh() ? "继续" : "Resume"}
                  onPress={() => props.onResume()}
                />
              </If>
              <ToneButton
                testID="meetings-stop-btn"
                variant="danger"
                size="sm"
                disabled={props.busy()}
                label={isZh() ? "停止并落盘" : "Stop & Save"}
                onPress={() => props.onStop()}
              />
            </View>
          </If>
        </View>
      </View>

      {/* Row 2: Capture Mode + Consent Mode + PIPL Hard-Lock Indicator */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2 flex-wrap">
          <ToneSegmented
            testID="meetings-capture-mode"
            items={captureOptions()}
            value={props.captureMode}
            onChange={(m) => {
              if (!props.recording()) props.onCaptureModeChange(m);
            }}
          />
          <ToneSegmented
            testID="meetings-consent-mode"
            items={consentOptions()}
            value={props.consentMode}
            onChange={(m) => {
              if (!props.recording()) props.onConsentModeChange(m);
            }}
          />
        </View>

        <View class="flex-row items-center gap-2">
          <ToneBadge
            label={isZh() ? "PIPL: 跨会议声纹已锁闭" : "PIPL: Cross-Meeting Voiceprint Locked Off"}
            tone="accent"
          />
          <If when={props.devices().length > 0}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {isZh() ? `${props.devices().length} 个音频设备` : `${props.devices().length} audio devices`}
            </Text>
          </If>
        </View>
      </View>

      {/* Row 3: Real-time Audio Level Meter */}
      <View class="gap-1.5">
        <View class="flex-row items-center justify-between">
          <Text class="text-xs text-ink-secondary">
            {isZh() ? "实时音频电平 (dBFS)" : "Live Audio Level (dBFS)"}
          </Text>
          <Text testID="meetings-level-readout" class="text-xs font-mono text-ink-secondary tabular-nums">
            {`${Math.round(props.levelDb())} dB (${levelPct()}%)`}
          </Text>
        </View>
        <View class="h-2 w-full rounded-full bg-tint-field overflow-hidden">
          <View
            testID="meetings-level-bar"
            style={{ width: `${levelPct()}%` }}
            class={`h-full rounded-full ${levelPct() > 80 ? "bg-destructive" : levelPct() > 45 ? "bg-cobalt" : "bg-added"}`}
          />
        </View>
      </View>
    </View>
  );
}
