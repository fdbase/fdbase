/**
 * MeetingSettingsPopover — Focused, icon-led pre-recording quick menu.
 * Separation of concerns:
 * - High-frequency controls live here: capture source (visual icon tiles), direct-pick input
 *   device list (zero nested select menus), and conditional on-device live dictation toggle
 *   (rendered only when available on this Mac).
 * - Low-frequency compliance & default policies (PIPL consent disclosure, voiceprint lock
 *   details, offline spool, watch folders) live cleanly in `Settings -> Audio`.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { navigate } from "../../lib/store";
import type { AudioDevice } from "../../lib/types";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  type ToneIconName,
  TonePopover,
  TonePopoverContent,
  ToneSwitch,
} from "../../ui";
import { formatAudioDeviceName, resolveAudioDeviceIcon } from "./audioPrefs";
import { type CaptureMode, levelDbToPercent } from "./meetingsBridge";

export interface MeetingSettingsPopoverProps {
  captureMode: () => CaptureMode;
  onCaptureModeChange: (mode: CaptureMode) => void;
  recording: () => boolean;
  levelDb: () => number;
  devices: () => AudioDevice[];
  selectedDeviceId: () => string;
  onSelectDevice: (deviceId: string) => void;
  speechAvailable: () => boolean;
  speechEnabled: () => boolean;
  speechActive: () => boolean;
  onToggleSpeech: (enabled: boolean) => void;
  onOpenAudioSettings?: () => void;
  placement?: "top" | "bottom";
  align?: "start" | "center" | "end";
  trigger: JSX.Element;
}

const MINI_METER_WEIGHTS = [0.55, 1.0, 0.7] as const;

interface CaptureTileSpec {
  value: CaptureMode;
  icon: ToneIconName;
  label: string;
  testID: string;
}

export function MeetingSettingsPopover(props: MeetingSettingsPopoverProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const open = signal(false);
  const levelPct = () => levelDbToPercent(props.levelDb());

  const captureTiles = (): readonly CaptureTileSpec[] => [
    {
      value: "system_and_mic",
      icon: "audio-lines",
      label: isZh() ? "系统 + 麦" : "System + Mic",
      testID: "meetings-mode-dual",
    },
    {
      value: "mic",
      icon: "mic",
      label: isZh() ? "仅麦克风" : "Mic Only",
      testID: "meetings-mode-mic",
    },
  ];

  const effectiveDeviceId = (): string => {
    const selected = props.selectedDeviceId();
    if (selected) return selected;
    const list = props.devices();
    const def = list.find((d) => d.isDefault && d.kind === "mic") ?? list.find((d) => d.isDefault);
    return def?.id ?? "";
  };

  const handleOpenAudioSettings = () => {
    open.set(false);
    if (props.onOpenAudioSettings) {
      props.onOpenAudioSettings();
    } else {
      navigate("settings", { settingsSection: "audio" });
    }
  };

  return (
    <TonePopover
      open={open()}
      onOpenChange={(e) => open.set(e.open)}
      placement={props.placement ?? "top"}
      align={props.align ?? "end"}
      offset={10}
      popupClass="w-[272px] p-2"
      trigger={props.trigger}
    >
      <TonePopoverContent testID="meetings-settings-popover" class="gap-1.5">
        {/* 1. Tactile 2-tile capture mode switcher (icon-led, self-explanatory) */}
        <View testID="meetings-capture-mode" class="flex-row gap-1.5">
          <Each of={captureTiles()} key={(tile) => tile.value}>
            {(tile) => {
              const isSelected = () => props.captureMode() === tile().value;
              const isDisabled = () => props.recording();
              return (
                <Button
                  testID={tile().testID}
                  selected={isSelected()}
                  disabled={isDisabled()}
                  accessibilityLabel={tile().label}
                  style={resolveMotionStyle({
                    ...G2,
                    transitionProperty: "background-color, border-color, transform, opacity",
                    transitionDuration: 140,
                    transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
                  })}
                  class={`flex-1 min-w-0 rounded-[10px] border px-2 py-2 items-center justify-center gap-1.5 ${
                    isSelected()
                      ? "bg-tint-strong border-cobalt/35"
                      : "bg-surface/60 border-transparent hover:bg-tint-field"
                  } ${isDisabled() ? "opacity-55" : "active:scale-[0.97]"}`}
                  onPress={() => {
                    if (!props.recording()) props.onCaptureModeChange(tile().value);
                  }}
                >
                  <View
                    style={G2}
                    class={`h-7 w-7 rounded-[8px] items-center justify-center ${
                      isSelected() ? "bg-cobalt/12" : "bg-tint-field"
                    }`}
                  >
                    <ToneIcon
                      name={tile().icon}
                      size={15}
                      class={isSelected() ? "tint-cobalt" : "tint-ink-secondary"}
                    />
                  </View>
                  <Text
                    style={{ numberOfLines: 1 }}
                    class={`text-sm truncate ${
                      isSelected() ? "font-medium text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {tile().label}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        <View class="h-[1px] bg-border/60 mx-1" />

        {/* 2. Direct-pick input device list (smart device icons, zero nested dropdowns) */}
        <Scroll testID="meetings-device-list" class="max-h-[176px]" contentClass="gap-0.5">
          <If
            when={props.devices().length > 0}
            else={
              <View class="rounded-[8px] bg-tint-field/60 px-2 py-1.5 flex-row items-center gap-2">
                <View style={G2} class="h-6 w-6 rounded-[6px] bg-cobalt/12 items-center justify-center shrink-0">
                  <ToneIcon name="mic" size={13} class="tint-cobalt" />
                </View>
                <Text class="flex-1 text-sm font-medium text-foreground truncate">
                  {isZh() ? "系统默认" : "System Default"}
                </Text>
                <ToneIcon name="check" size={13} class="tint-cobalt shrink-0" />
              </View>
            }
          >
            <Each of={props.devices()} key={(dev) => dev.id}>
              {(dev) => {
                const isSelected = () => effectiveDeviceId() === dev().id;
                const isDisabled = () => props.recording();
                const iconName = () => resolveAudioDeviceIcon(dev());
                return (
                  <Button
                    testID={`meetings-device-${dev().id}`}
                    selected={isSelected()}
                    disabled={isDisabled()}
                    accessibilityLabel={formatAudioDeviceName(dev().name)}
                    style={resolveMotionStyle({
                      ...G2,
                      transitionProperty: "background-color, transform, opacity",
                      transitionDuration: 120,
                      transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
                    })}
                    class={`w-full rounded-[8px] px-2 py-1.5 flex-row items-center gap-2 ${
                      isSelected()
                        ? "bg-tint-strong"
                        : "bg-transparent hover:bg-tint-field"
                    } ${isDisabled() ? "opacity-60" : "active:scale-[0.985]"}`}
                    onPress={() => {
                      if (!props.recording()) props.onSelectDevice(dev().id);
                    }}
                  >
                    <View
                      style={G2}
                      class={`h-6 w-6 rounded-[6px] items-center justify-center shrink-0 ${
                        isSelected() ? "bg-cobalt/12" : "bg-tint-field/70"
                      }`}
                    >
                      <ToneIcon
                        name={iconName()}
                        size={13}
                        class={isSelected() ? "tint-cobalt" : "tint-ink-secondary"}
                      />
                    </View>
                    <Text
                      style={{ numberOfLines: 1 }}
                      class={`flex-1 min-w-0 text-sm truncate text-left ${
                        isSelected() ? "font-medium text-foreground" : "text-ink-secondary"
                      }`}
                    >
                      {formatAudioDeviceName(dev().name)}
                    </Text>

                    <If when={isSelected() && props.recording()}>
                      <View testID="meetings-popover-live-meter" class="flex-row items-center gap-[2px] h-3 shrink-0">
                        {MINI_METER_WEIGHTS.map((weight) => {
                          const scaleY = () =>
                            Math.max(0.25, Math.min(1, 0.25 + (levelPct() / 100) * 0.75 * weight));
                          return (
                            <View
                              style={resolveMotionStyle({
                                height: 12,
                                transform: [{ scaleY: scaleY() }],
                                transitionProperty: "transform",
                                transitionDuration: 90,
                                transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
                              })}
                              class="w-[2.5px] rounded-full bg-cobalt"
                            />
                          );
                        })}
                      </View>
                    </If>

                    <If
                      when={isSelected()}
                      else={
                        <If when={dev().isDefault}>
                          <Text class="text-xs text-ink-tertiary shrink-0">
                            {isZh() ? "默认" : "Default"}
                          </Text>
                        </If>
                      }
                    >
                      <ToneIcon name="check" size={13} class="tint-cobalt shrink-0" />
                    </If>
                  </Button>
                );
              }}
            </Each>
          </If>
        </Scroll>

        {/* 3. On-device live dictation (rendered strictly when available on this Mac) */}
        <If when={props.speechAvailable()}>
          <View class="h-[1px] bg-border/60 mx-1" />
          <View class="px-2 py-1 flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <View
                style={G2}
                class={`h-6 w-6 rounded-[6px] items-center justify-center shrink-0 ${
                  props.speechEnabled() ? "bg-cobalt/12" : "bg-tint-field/70"
                }`}
              >
                <ToneIcon
                  name="sparkles"
                  size={13}
                  class={props.speechEnabled() ? "tint-cobalt" : "tint-ink-secondary"}
                />
              </View>
              <Text class="text-sm font-medium text-foreground truncate">
                {isZh() ? "实时听写" : "Live Dictation"}
              </Text>
              <If when={props.speechActive()}>
                <View class="h-1.5 w-1.5 rounded-full bg-added shrink-0" />
              </If>
            </View>
            <ToneSwitch
              testID="meetings-speech-toggle"
              size="sm"
              checked={props.speechEnabled()}
              accessibilityLabel={isZh() ? "实时听写" : "Live Dictation"}
              onChange={(checked) => props.onToggleSpeech(checked)}
            />
          </View>
        </If>

        {/* 4. Separation-of-concerns handoff to Settings -> Audio (compliance & defaults) */}
        <View class="h-[1px] bg-border/60 mx-1" />
        <Button
          testID="meetings-open-audio-settings"
          accessibilityLabel={isZh() ? "音频与合规设置" : "Audio & Privacy Settings"}
          style={resolveMotionStyle({ ...G2, ...MOTION.hover })}
          class="w-full rounded-[8px] px-2 py-1.5 flex-row items-center justify-between gap-2 hover:bg-tint-field active:scale-[0.985]"
          onPress={handleOpenAudioSettings}
        >
          <View class="flex-row items-center gap-2 min-w-0">
            <ToneIcon name="shield" size={13} class="tint-ink-tertiary shrink-0" />
            <Text class="text-xs text-ink-secondary truncate">
              {isZh() ? "音频与合规设置" : "Audio & Privacy"}
            </Text>
          </View>
          <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
        </Button>
      </TonePopoverContent>
    </TonePopover>
  );
}
