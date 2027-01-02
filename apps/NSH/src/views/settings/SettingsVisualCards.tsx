/**
 * SettingsVisualCards — Reusable visual selector & progressive-disclosure primitives
 * for NSH Settings panes (Tone UI v1.3, strictly zero redundant prose subtitles):
 * - `SETTINGS_THEME_ASSETS` / `SETTINGS_PERMISSION_MODE_ASSETS`: Nano Banana PNG assets
 * - `SettingsOptionCards<T>`: card-grid selector (`image` preview/squircle, `icon`, or `glyph` + title)
 * - `SettingsHiddenDetail`: progressive-disclosure control hiding raw URLs/hashes/IDs behind
 *   a human-readable label + one-click Copy button + optional Eye reveal toggle
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { Image, type ImageAsset, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import modeAskImg from "../../../assets/settings/mode-ask.png";
import modeAutoImg from "../../../assets/settings/mode-auto.png";
import modeGuardedImg from "../../../assets/settings/mode-guarded.png";
import modePlanImg from "../../../assets/settings/mode-plan.png";
import themeDarkImg from "../../../assets/settings/theme-dark.png";
import themeLightImg from "../../../assets/settings/theme-light.png";
import themeSystemImg from "../../../assets/settings/theme-system.png";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { AppearanceMode, ExecutionPermissionMode } from "../../lib/types";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneCopyButton,
  ToneIcon,
  type ToneIconName,
  ToneTooltip,
} from "../../ui";

export const SETTINGS_THEME_ASSETS: Record<AppearanceMode, ImageAsset> = {
  system: themeSystemImg,
  light: themeLightImg,
  dark: themeDarkImg,
};

export const SETTINGS_PERMISSION_MODE_ASSETS: Record<ExecutionPermissionMode, ImageAsset> = {
  plan: modePlanImg,
  ask: modeAskImg,
  guarded: modeGuardedImg,
  auto: modeAutoImg,
};

export interface SettingsOptionCardItem<T extends string> {
  value: T;
  title: string;
  /** Optional Nano Banana asset (480x270 preview banner or 160x160 squircle badge). */
  image?: ImageAsset;
  /** Visual framing when `image` is set: `"preview"` (16:9 card banner) or `"badge"` (44x44 squircle). */
  imageVariant?: "preview" | "badge";
  /** Monochrome Lucide icon rendered via `ToneIcon`. */
  icon?: ToneIconName;
  /** Typographic specimen glyph (e.g. `Aa`, `</>`) rendered with optional `glyphFontFamily`. */
  glyph?: string;
  /** Optional font family override for typographic specimen `glyph`. */
  glyphFontFamily?: string;
  testID?: string;
}

export interface SettingsOptionCardsProps<T extends string> {
  items: readonly SettingsOptionCardItem<T>[];
  value: T | (() => T);
  onChange: (value: T) => void;
  /** Compact padding/height for 4-5 column dense selectors. */
  compact?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
}

export function SettingsOptionCards<T extends string>(
  props: SettingsOptionCardsProps<T>,
): JSX.Element {
  const currentValue = (): T =>
    typeof props.value === "function" ? (props.value as () => T)() : props.value;

  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class={`flex-row items-stretch gap-2.5 w-full ${props.class ?? ""}`}
    >
      <Each of={props.items} key={(item) => item.value}>
        {(item) => {
          const isSelected = () => currentValue() === item().value;
          const isPreview = () => Boolean(item().image) && item().imageVariant === "preview";
          const isBadgeImage = () => Boolean(item().image) && item().imageVariant !== "preview";
          const isGlyph = () => !item().image && Boolean(item().glyph);
          const isIconOnly = () => !item().image && !item().glyph && Boolean(item().icon);

          return (
            <Button
              testID={item().testID}
              accessibilityLabel={item().title}
              style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
              onPress={() => props.onChange(item().value)}
              class={`relative flex-1 min-w-0 rounded-[10px] border overflow-hidden items-center justify-center active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                isPreview()
                  ? "p-2 gap-2"
                  : props.compact
                    ? "px-2 py-2.5 gap-1.5"
                    : "px-3 py-3 gap-2"
              } ${
                isSelected()
                  ? "border-foreground bg-tint-strong"
                  : "border-border bg-background/60 hover:bg-tint-field hover:border-outline"
              }`}
            >
              {/* Selected corner check badge */}
              <If when={isSelected()}>
                <View class="absolute top-1.5 right-1.5 w-4 h-4 rounded-full bg-foreground items-center justify-center z-10">
                  <ToneIcon name="check" size={10} class="tint-background" />
                </View>
              </If>

              {/* Variant A: 16:9 Nano Banana preview card */}
              <If when={isPreview()}>
                <View
                  style={G2}
                  class="w-full h-[88px] rounded-[8px] overflow-hidden border border-border/60 bg-tint-field"
                >
                  <Image
                    src={item().image!}
                    style={{ width: "100%", height: "100%", objectFit: "cover" }}
                  />
                </View>
                <View class="flex-row items-center justify-center gap-1.5 max-w-full px-1">
                  <If when={Boolean(item().icon)}>
                    <ToneIcon
                      name={item().icon!}
                      size={13}
                      class={isSelected() ? "tint-foreground shrink-0" : "tint-ink-secondary shrink-0"}
                    />
                  </If>
                  <Text
                    class={`text-sm font-medium truncate ${
                      isSelected() ? "text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {item().title}
                  </Text>
                </View>
              </If>

              {/* Variant B: 44x44 Nano Banana squircle icon badge */}
              <If when={isBadgeImage()}>
                <View
                  style={G2}
                  class="w-[44px] h-[44px] rounded-[10px] overflow-hidden bg-tint-field"
                >
                  <Image
                    src={item().image!}
                    style={{ width: "100%", height: "100%", objectFit: "cover" }}
                  />
                </View>
                <Text
                  class={`text-sm font-medium text-center truncate max-w-full ${
                    isSelected() ? "text-foreground" : "text-ink-secondary"
                  }`}
                >
                  {item().title}
                </Text>
              </If>

              {/* Variant C: Typographic specimen glyph (Aa, </>) */}
              <If when={isGlyph()}>
                <View
                  style={G2}
                  class="w-full h-[40px] rounded-[8px] bg-tint-field items-center justify-center px-2"
                >
                  <Text
                    style={
                      item().glyphFontFamily ? { fontFamily: item().glyphFontFamily } : undefined
                    }
                    class="text-lg font-semibold text-foreground"
                  >
                    {item().glyph}
                  </Text>
                </View>
                <Text
                  class={`text-sm font-medium text-center truncate max-w-full ${
                    isSelected() ? "text-foreground" : "text-ink-secondary"
                  }`}
                >
                  {item().title}
                </Text>
              </If>

              {/* Variant D: Monochrome icon badge + title */}
              <If when={isIconOnly()}>
                <View
                  style={G2}
                  class={`rounded-[8px] bg-tint-field items-center justify-center ${
                    props.compact ? "w-6 h-6" : "w-7 h-7"
                  }`}
                >
                  <ToneIcon
                    name={item().icon!}
                    size={props.compact ? 13 : 15}
                    class={isSelected() ? "tint-foreground" : "tint-ink-secondary"}
                  />
                </View>
                <Text
                  class={`text-sm font-medium text-center truncate max-w-full ${
                    isSelected() ? "text-foreground" : "text-ink-secondary"
                  }`}
                >
                  {item().title}
                </Text>
              </If>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

export interface SettingsHiddenDetailProps {
  /** Human-readable label shown by default (e.g. "本机服务", "接口地址", "已生成"). */
  label: string;
  /** Technical value (URL, origin, SPKI hash, Install ID, CLI command) hidden by default. */
  value: string;
  /** Optional leading icon rendered inside the pill. */
  icon?: ToneIconName;
  /** Allow eye/eye-off temporary reveal toggle (default `true`). */
  revealable?: boolean;
  /** Optional custom toast title on copy. */
  copiedToast?: string;
  testID?: string;
  class?: string;
}

export function SettingsHiddenDetail(props: SettingsHiddenDetailProps): JSX.Element {
  const revealed = signal(false);
  const canReveal = () => props.revealable !== false;
  const hasValue = () => props.value.trim().length > 0;

  return (
    <If
      when={hasValue()}
      else={
        <Text testID={props.testID} class="text-sm text-ink-tertiary">
          —
        </Text>
      }
    >
      <View
        testID={props.testID}
        style={G2}
        class={`flex-row items-center gap-1 rounded-[8px] bg-tint-field px-2 py-0.5 max-w-full ${props.class ?? ""}`}
      >
        <If when={Boolean(props.icon)}>
          <ToneIcon name={props.icon!} size={12} class="tint-ink-tertiary shrink-0" />
        </If>

        <If
          when={revealed()}
          else={
            <Text class="text-sm text-ink-secondary truncate max-w-[180px]">{props.label}</Text>
          }
        >
          <Text
            testID={props.testID ? `${props.testID}-value` : undefined}
            class="text-sm font-mono text-ink-secondary truncate max-w-[260px] tabular-nums"
          >
            {props.value}
          </Text>
        </If>

        <ToneCopyButton
          size="icon"
          text={() => props.value}
          accessibilityLabel={t("settings.detail.copy")}
          tooltip={t("settings.detail.copy")}
          testID={props.testID ? `${props.testID}-copy` : undefined}
          class="h-6 w-6"
          onCopied={() =>
            pushToast({
              title: props.copiedToast ?? t("settings.detail.copiedToast"),
              severity: "success",
            })
          }
        />

        <If when={canReveal()}>
          <Button
            testID={props.testID ? `${props.testID}-reveal` : undefined}
            accessibilityLabel={
              revealed() ? t("settings.detail.hide") : t("settings.detail.reveal")
            }
            tooltip={
              <ToneTooltip
                label={revealed() ? t("settings.detail.hide") : t("settings.detail.reveal")}
                placement="top"
              />
            }
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => revealed.update((prev) => !prev)}
            class="h-6 w-6 rounded-sm items-center justify-center bg-transparent hover:bg-tint-strong/60 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring shrink-0"
          >
            <ToneIcon
              name={revealed() ? "eye-off" : "eye"}
              size={12}
              class="tint-ink-secondary"
            />
          </Button>
        </If>
      </View>
    </If>
  );
}
