/**
 * MeetingSettingsPopover — Shared recording & compliance settings popover used by both
 * the idle Launcher canvas and the active detail MeetingDockBar.
 * Houses dual-track capture mode, input device, PIPL consent mode, macOS Speech dictation,
 * live dBFS readout, and FLAC / voiceprint-lock indicators cleanly out of sight until opened.
 */
import { type JSX, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioDevice } from "../../lib/types";
import {
  ToneBadge,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
  ToneSegmented,
  ToneSwitch,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { type CaptureMode, type ConsentMode, levelDbToPercent } from "./meetingsBridge";

export interface MeetingSettingsPopoverProps {
  captureMode: () => CaptureMode;
  onCaptureModeChange: (mode: CaptureMode) => void;
  consentMode: () => ConsentMode;
  onConsentModeChange: (mode: ConsentMode) => void;
  recording: () => boolean;
  levelDb: () => number;
  devices: () => AudioDevice[];
  selectedDeviceId: () => string;
  onSelectDevice: (deviceId: string) => void;
  speechAvailable: () => boolean;
  speechEnabled: () => boolean;
  speechActive: () => boolean;
  speechBackend: () => string;
  onToggleSpeech: (enabled: boolean) => void;
  placement?: "top" | "bottom";
  align?: "start" | "center" | "end";
  trigger: JSX.Element;
}

export function MeetingSettingsPopover(props: MeetingSettingsPopoverProps): JSX.Element {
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
      const tag =
        dev.kind === "system_loopback" || dev.kind === "system"
          ? (isZh() ? "系统回环" : "Loopback")
          : (isZh() ? "麦克风" : "Mic");
      items.push({
        value: dev.id,
        title: `${dev.name} (${tag}${dev.isDefault ? (isZh() ? " · 默认" : " · Default") : ""})`,
      });
    }
    return items;
  };

  return (
    <TonePopover
      placement={props.placement ?? "top"}
      align={props.align ?? "end"}
      offset={10}
      popupClass="w-[336px] p-3.5"
      trigger={props.trigger}
    >
      <TonePopoverContent class="gap-3">
        <View class="flex-row items-center justify-between">
          <Text class="text-lg font-semibold text-foreground">
            {isZh() ? "录音与合规设置" : "Recording & Compliance"}
          </Text>
          <Text testID="meetings-level-readout" class="text-xs font-mono text-ink-tertiary tabular-nums">
            {`${Math.round(props.levelDb())} dB (${levelPct()}%)`}
          </Text>
        </View>

        <View class="gap-1.5">
          <Text class="text-base font-medium text-ink-secondary">{isZh() ? "采集模式" : "Capture Mode"}</Text>
          <ToneSegmented
            testID="meetings-capture-mode"
            items={captureOptions()}
            value={props.captureMode}
            onChange={(m) => { if (!props.recording()) props.onCaptureModeChange(m); }}
          />
        </View>

        <View class="gap-1.5">
          <Text class="text-base font-medium text-ink-secondary">{isZh() ? "输入设备" : "Audio Input"}</Text>
          <StyledSelect
            testID="meetings-device-select"
            items={deviceItems()}
            value={props.selectedDeviceId() || "__default__"}
            placeholder={isZh() ? "选择音频输入设备" : "Select audio device"}
            accessibilityLabel={isZh() ? "音频输入设备" : "Audio input device"}
            onChange={(val) => {
              if (!props.recording()) props.onSelectDevice(!val || val === "__default__" ? "" : val);
            }}
          />
        </View>

        <View class="gap-1.5">
          <Text class="text-base font-medium text-ink-secondary">{isZh() ? "参会告知方式" : "Consent Notice"}</Text>
          <ToneSegmented
            testID="meetings-consent-mode"
            items={consentOptions()}
            value={props.consentMode}
            onChange={(m) => { if (!props.recording()) props.onConsentModeChange(m); }}
          />
        </View>

        <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border/60">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-base font-medium text-foreground">
              {isZh() ? "实时本机听写 (macOS Speech)" : "Live On-Device Dictation"}
            </Text>
            <Text class="text-sm text-ink-tertiary truncate">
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
            <Text class="text-sm text-ink-secondary truncate">
              {isZh() ? "PIPL: 跨会议声纹已锁闭" : "PIPL: Voiceprint locked off"}
            </Text>
          </View>
          <ToneBadge label="FLAC" tone="neutral" />
        </View>
      </TonePopoverContent>
    </TonePopover>
  );
}
