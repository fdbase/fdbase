/**
 * MeetingRecorderBar — PIPL-compliant one-click recording controls (Dual-Track / Mic-only),
 * audio input device selector, on-device macOS Speech dictation toggle, Pause / Resume / Stop,
 * live elapsed timer, FLAC chunk telemetry, and real-time audio level meter.
 */
import { type JSX, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioDevice } from "../../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  ToneSwitch,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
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
  selectedDeviceId: () => string;
  onSelectDevice: (deviceId: string) => void;
  speechAvailable: () => boolean;
  speechEnabled: () => boolean;
  speechActive: () => boolean;
  speechBackend: () => string;
  onToggleSpeech: (enabled: boolean) => void;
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

  const deviceItems = (): SelectItem[] => {
    const list = props.devices();
    const items: SelectItem[] = [
      {
        value: "__default__",
        title: isZh() ? "系统默认输入设备" : "System Default Input",
      },
    ];
    for (const dev of list) {
      const tag =
        dev.kind === "system_loopback" || dev.kind === "system"
          ? isZh()
            ? "系统回环"
            : "Loopback"
          : isZh()
            ? "麦克风"
            : "Mic";
      const suffix = dev.isDefault ? (isZh() ? " · 默认" : " · Default") : "";
      items.push({
        value: dev.id,
        title: `${dev.name} (${tag}${suffix})`,
      });
    }
    return items;
  };

  return (
    <View
      testID="meetings-recorder-bar"
      style={G2}
      class="rounded-[16px] bg-surface border border-border p-4 gap-3.5"
    >
      {/* Top Row: Meeting Title + Status Badges + Primary Record Controls */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-1 min-w-[220px]">
          <ToneInput
            testID="meetings-title-input"
            value={props.title()}
            placeholder={
              isZh() ? "输入会议主题（如：Q1 架构评审同步）" : "Meeting title (e.g. Q1 Architecture Sync)"
            }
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
                label={isZh() ? "停止并同步" : "Stop & Sync"}
                onPress={() => props.onStop()}
              />
            </View>
          </If>
        </View>
      </View>

      {/* Row 2: Capture Mode + Consent Mode + Audio Input Device Selector */}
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

        <View class="flex-row items-center gap-2 flex-wrap">
          <View class="w-[220px]">
            <StyledSelect
              testID="meetings-device-select"
              items={deviceItems()}
              value={props.selectedDeviceId() || "__default__"}
              placeholder={isZh() ? "选择音频输入设备" : "Select audio device"}
              accessibilityLabel={isZh() ? "音频输入设备" : "Audio input device"}
              onChange={(val) => {
                if (props.recording()) return;
                props.onSelectDevice(!val || val === "__default__" ? "" : val);
              }}
            />
          </View>
          <ToneBadge
            label={isZh() ? "PIPL: 跨会议声纹已锁闭" : "PIPL: Cross-Meeting Voiceprint Locked Off"}
            tone="accent"
          />
        </View>
      </View>

      {/* Row 3: Real-time macOS On-Device Speech Dictation Toggle & FLAC Telemetry */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap rounded-[12px] bg-background border border-border px-3 py-2">
        <View class="flex-row items-center gap-2.5 flex-wrap">
          <ToneSwitch
            testID="meetings-speech-toggle"
            size="sm"
            checked={props.speechAvailable() && props.speechEnabled()}
            disabled={!props.speechAvailable()}
            accessibilityLabel={
              isZh() ? "实时本机听写（macOS Speech）" : "Real-time On-Device Dictation (macOS Speech)"
            }
            onChange={(checked) => props.onToggleSpeech(checked)}
          />
          <Text class="text-xs font-medium text-foreground">
            {isZh() ? "实时本机听写（macOS Speech）" : "Live On-Device Dictation (macOS Speech)"}
          </Text>
          <If
            when={props.speechAvailable()}
            else={
              <Text testID="meetings-speech-unavailable-hint" class="text-xs text-ink-tertiary">
                {isZh()
                  ? "本机听写不可用，可手动记录要点或录后云端同步"
                  : "On-device speech unavailable; add notes manually or sync after recording"}
              </Text>
            }
          >
            <ToneBadge
              label={
                props.speechActive()
                  ? isZh()
                    ? "实时听写中"
                    : "Listening"
                  : props.speechEnabled()
                    ? isZh()
                      ? `就绪 (${props.speechBackend() || "macOS Speech"})`
                      : `Ready (${props.speechBackend() || "macOS Speech"})`
                    : isZh()
                      ? "已关闭"
                      : "Off"
              }
              tone={props.speechActive() ? "success" : "neutral"}
            />
          </If>
        </View>

        <View class="flex-row items-center gap-2">
          <ToneBadge label="FLAC 无损压缩" tone="neutral" />
          <If when={props.flacChunkCount() > 0}>
            <Text
              testID="meetings-flac-chunks-readout"
              class="text-xs font-mono text-ink-secondary tabular-nums"
            >
              {isZh()
                ? `已落盘 ${props.flacChunkCount()} 分片 · ${formatChunkBytes(props.flacChunkBytes())}`
                : `${props.flacChunkCount()} FLAC chunks · ${formatChunkBytes(props.flacChunkBytes())}`}
            </Text>
          </If>
        </View>
      </View>

      {/* Row 4: Real-time Audio Level Meter */}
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
