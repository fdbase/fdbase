/**
 * MeetingDockBar — Granola/Hyprnote-inspired floating bottom lifecycle capsule.
 * - Idle: compact [ ● Start Recording ] + subtle mode summary + [ ⚙ ] settings popover.
 * - Recording / Paused: live dot + elapsed timer + 5-bar mini audio meter + Pause/Resume + Stop.
 * All engineering/compliance settings live cleanly inside the gear popover.
 */
import { type JSX, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioDevice } from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
  ToneSegmented,
  ToneSwitch,
  ToneTooltip,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  type CaptureMode,
  type ConsentMode,
  formatDurationSec,
  levelDbToPercent,
} from "./meetingsBridge";

export interface MeetingDockBarProps {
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

const METER_WEIGHTS = [0.45, 0.8, 1.0, 0.72, 0.5] as const;

export function MeetingDockBar(props: MeetingDockBarProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const levelPct = () => levelDbToPercent(props.levelDb());

  const captureOptions = () => [
    { value: "system_and_mic" as CaptureMode, label: isZh() ? "双轨（系统+麦）" : "Dual Track", testID: "meetings-mode-dual" },
    { value: "mic" as CaptureMode, label: isZh() ? "仅麦克风" : "Mic Only", testID: "meetings-mode-mic" },
  ];

  const consentOptions = () => [
    { value: "explicit_banner" as ConsentMode, label: isZh() ? "横幅告知" : "Banner", testID: "meetings-consent-banner" },
    { value: "announced" as ConsentMode, label: isZh() ? "口头告知" : "Announced", testID: "meetings-consent-announced" },
    { value: "local_private" as ConsentMode, label: isZh() ? "本机私有" : "Private", testID: "meetings-consent-private" },
  ];

  const deviceItems = (): SelectItem[] => {
    const items: SelectItem[] = [{ value: "__default__", title: isZh() ? "系统默认输入设备" : "System Default Input" }];
    for (const dev of props.devices()) {
      const tag = dev.kind === "system_loopback" || dev.kind === "system" ? (isZh() ? "系统回环" : "Loopback") : (isZh() ? "麦克风" : "Mic");
      items.push({ value: dev.id, title: `${dev.name} (${tag}${dev.isDefault ? (isZh() ? " · 默认" : " · Default") : ""})` });
    }
    return items;
  };

  const modeSummary = (): string => {
    const cap = props.captureMode() === "system_and_mic" ? (isZh() ? "双轨" : "Dual") : (isZh() ? "单麦" : "Mic");
    const speech = props.speechAvailable() && props.speechEnabled() ? (isZh() ? "实时听写" : "Live ASR") : (isZh() ? "本地录音" : "Audio");
    return `${cap} · ${speech}`;
  };

  return (
    <View
      testID="meetings-dock-wrapper"
      style={{ pointerEvents: "box-none" }}
      class="absolute bottom-5 left-0 right-0 items-center px-6"
    >
      <View
        testID="meetings-recorder-bar"
        style={G2}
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
              <Text class="text-xs text-ink-tertiary pr-1">{modeSummary()}</Text>
            </View>
          }
        >
          <View class="flex-row items-center gap-3">
            <View class="flex-row items-center gap-2 pl-1">
              <View class={`h-2 w-2 rounded-full ${props.paused() ? "bg-warning" : "bg-destructive"}`} />
              <Text testID="meetings-duration-readout" class="text-sm font-mono font-semibold text-foreground tabular-nums">
                {formatDurationSec(props.durationSec())}
              </Text>
            </View>

            <View testID="meetings-level-bar" class="flex-row items-center gap-0.5 h-5 px-1">
              {METER_WEIGHTS.map((weight) => {
                const barHeight = () => (props.paused() ? 4 : Math.max(4, Math.round(4 + (levelPct() / 100) * 14 * weight)));
                const barColor = () =>
                  props.paused() ? "bg-ink-tertiary/40" : levelPct() > 80 ? "bg-destructive" : levelPct() > 45 ? "bg-cobalt" : "bg-added";
                return <View style={{ height: barHeight() }} class={`w-[3px] rounded-full ${barColor()}`} />;
              })}
            </View>

            <If when={props.flacChunkCount() > 0}>
              <Text testID="meetings-flac-chunks-readout" class="text-[11px] font-mono text-ink-tertiary tabular-nums">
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

        {/* Gear Settings Popover */}
        <TonePopover
          placement="top"
          align="end"
          offset={10}
          popupClass="w-[336px] p-3.5"
          trigger={
            <Button
              testID="meetings-settings-trigger"
              accessibilityLabel={isZh() ? "录音与合规设置" : "Recording & compliance settings"}
              tooltip={<ToneTooltip label={isZh() ? "录音与合规设置" : "Recording settings"} />}
              style={MOTION.press}
              class="h-7 w-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95]"
            >
              <ToneIcon name="sliders-horizontal" size={14} class="tint-ink-secondary" />
            </Button>
          }
        >
          <TonePopoverContent class="gap-3">
            <View class="flex-row items-center justify-between">
              <Text class="text-xs font-semibold text-foreground">{isZh() ? "录音与合规设置" : "Recording & Compliance"}</Text>
              <Text testID="meetings-level-readout" class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                {`${Math.round(props.levelDb())} dB (${levelPct()}%)`}
              </Text>
            </View>

            <View class="gap-1.5">
              <Text class="text-[11px] text-ink-secondary">{isZh() ? "采集模式" : "Capture Mode"}</Text>
              <ToneSegmented
                testID="meetings-capture-mode"
                items={captureOptions()}
                value={props.captureMode}
                onChange={(m) => { if (!props.recording()) props.onCaptureModeChange(m); }}
              />
            </View>

            <View class="gap-1.5">
              <Text class="text-[11px] text-ink-secondary">{isZh() ? "输入设备" : "Audio Input"}</Text>
              <StyledSelect
                testID="meetings-device-select"
                items={deviceItems()}
                value={props.selectedDeviceId() || "__default__"}
                placeholder={isZh() ? "选择音频输入设备" : "Select audio device"}
                accessibilityLabel={isZh() ? "音频输入设备" : "Audio input device"}
                onChange={(val) => { if (!props.recording()) props.onSelectDevice(!val || val === "__default__" ? "" : val); }}
              />
            </View>

            <View class="gap-1.5">
              <Text class="text-[11px] text-ink-secondary">{isZh() ? "参会告知方式" : "Consent Notice"}</Text>
              <ToneSegmented
                testID="meetings-consent-mode"
                items={consentOptions()}
                value={props.consentMode}
                onChange={(m) => { if (!props.recording()) props.onConsentModeChange(m); }}
              />
            </View>

            <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border/60">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-xs font-medium text-foreground">{isZh() ? "实时本机听写 (macOS Speech)" : "Live On-Device Dictation"}</Text>
                <Text class="text-[11px] text-ink-tertiary truncate">
                  {props.speechAvailable()
                    ? (props.speechActive() ? (isZh() ? "实时听写中" : "Listening") : (props.speechBackend() || "macOS Speech"))
                    : (isZh() ? "本机听写不可用，可录后同步" : "Unavailable on this device")}
                </Text>
              </View>
              <ToneSwitch
                testID="meetings-speech-toggle"
                size="sm"
                checked={props.speechAvailable() && props.speechEnabled()}
                disabled={!props.speechAvailable()}
                accessibilityLabel={isZh() ? "实时本机听写" : "Live On-Device Dictation"}
                onChange={(checked) => props.onToggleSpeech(checked)}
              />
            </View>

            <View class="flex-row items-center justify-between gap-2 pt-2 border-t border-border/60">
              <View class="flex-row items-center gap-1.5 min-w-0">
                <ToneIcon name="shield" size={12} class="tint-cobalt shrink-0" />
                <Text class="text-[11px] text-ink-secondary truncate">{isZh() ? "PIPL: 跨会议声纹已锁闭" : "PIPL: Voiceprint locked off"}</Text>
              </View>
              <ToneBadge label="FLAC" tone="neutral" />
            </View>
          </TonePopoverContent>
        </TonePopover>
      </View>
    </View>
  );
}
