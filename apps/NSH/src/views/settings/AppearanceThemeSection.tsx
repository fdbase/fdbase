/**
 * AppearanceThemeSection — Two-layer Theme controls for Settings → Appearance:
 *   1. Color Scheme (`System` | `Light` | `Dark`)
 *   2. Accent Color swatch row (`Follow theme` + 6 curated WCAG AA hues) + compact live preview
 *   3. Active Theme Pack summary row with quick jump to Settings → Plugins (Themes tab)
 *
 * Strictly obeys NSH fine-grained reactivity (zero prop destructuring, zero nested Buttons).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  accentColor,
  activeThemePreset,
  appearanceMode,
  navigate,
  setAccentColor,
  setAppearanceMode,
} from "../../lib/store";
import {
  ACCENT_COLOR_ORDER,
  ACCENT_PALETTES,
  getThemePackSpec,
  resolveEffectiveAccentTokens,
} from "../../lib/themeEngine";
import type { AccentColor, AppearanceMode } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import { appearanceThemeCopy } from "./appearanceThemeLocale";
import { SettingsGroupCard, SettingsRow, SettingsRowIconBadge } from "./SettingsPrimitives";
import {
  SETTINGS_THEME_ASSETS,
  type SettingsOptionCardItem,
  SettingsOptionCards,
} from "./SettingsVisualCards";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export function AppearanceThemeSection(): JSX.Element {
  const copy = () => appearanceThemeCopy(resolvedLocale());

  const isDarkPreview = () =>
    appearanceMode() === "dark" ||
    (appearanceMode() === "system" && activeThemePreset() === "tone-obsidian-dark");

  const appearanceOptions = (): readonly SettingsOptionCardItem<AppearanceMode>[] => [
    {
      value: "system",
      title: t("settings.appearance.system"),
      image: SETTINGS_THEME_ASSETS.system,
      imageVariant: "preview",
      icon: "laptop",
      testID: "appearance-mode-system",
    },
    {
      value: "light",
      title: t("settings.appearance.light"),
      image: SETTINGS_THEME_ASSETS.light,
      imageVariant: "preview",
      icon: "sun",
      testID: "appearance-mode-light",
    },
    {
      value: "dark",
      title: t("settings.appearance.dark"),
      image: SETTINGS_THEME_ASSETS.dark,
      imageVariant: "preview",
      icon: "moon",
      testID: "appearance-mode-dark",
    },
  ];

  const swatchColorsFor = (id: AccentColor): { fill: string; fg: string } => {
    const dark = isDarkPreview();
    if (id === "default") {
      const packDefault = resolveEffectiveAccentTokens(activeThemePreset(), "default");
      const scheme = dark ? packDefault.dark : packDefault.light;
      return { fill: scheme.fill, fg: scheme.foreground };
    }
    const palette = ACCENT_PALETTES[id];
    const scheme = dark ? palette.dark : palette.light;
    return { fill: scheme.fill, fg: scheme.foreground };
  };

  const activePackSpec = () => getThemePackSpec(activeThemePreset());
  const activePackName = () => copy().themePacks[activeThemePreset()];
  const activeAccentName = () => copy().accents[accentColor()];

  return (
    <SettingsGroupCard
      highlighted={
        settingsHighlightAnchor() === "appearance-theme" ||
        settingsHighlightAnchor() === "appearance-accent"
      }
    >
      {/* Layer 1: Base Color Scheme */}
      <SettingsRow icon="palette" title={t("settings.appearance.label")} borderBottom={true}>
        <SettingsOptionCards
          items={appearanceOptions()}
          value={appearanceMode}
          accessibilityLabel={t("settings.appearance.a11y")}
          onChange={(mode) => setAppearanceMode(mode)}
        />
      </SettingsRow>

      {/* Layer 3: Accent Color Setting */}
      <View
        testID="appearance-accent-row"
        class="px-4 py-3.5 border-b border-border gap-3"
      >
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="sparkles" />
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-base font-medium text-foreground">
                {copy().accentLabel}
              </Text>
              <Text class="text-xs text-ink-tertiary">
                {copy().accentHint}
              </Text>
            </View>
          </View>
          <ToneBadge label={activeAccentName()} tone="accent" />
        </View>

        <View
          testID="appearance-accent-swatches"
          class="flex-row items-center gap-2 flex-wrap"
        >
          <Each of={[...ACCENT_COLOR_ORDER]} key={(id) => id}>
            {(id) => {
              const selected = () => accentColor() === id();
              const colors = () => swatchColorsFor(id());
              const label = () => copy().accents[id()];
              return (
                <Button
                  testID={`accent-swatch-${id()}`}
                  selected={selected()}
                  accessibilityLabel={`${copy().accentA11y}: ${label()}`}
                  style={{ ...G2, ...MOTION.press }}
                  onPress={() => setAccentColor(id())}
                  class={`h-8 px-2.5 rounded-full flex-row items-center gap-1.5 border ${
                    selected()
                      ? "bg-tint-strong border-foreground/55"
                      : "bg-tint-group border-border hover:bg-tint-field"
                  }`}
                >
                  <View
                    style={{
                      backgroundColor: colors().fill,
                    }}
                    class="w-4 h-4 rounded-full items-center justify-center border border-border"
                  >
                    <If when={selected()}>
                      <View
                        style={{ backgroundColor: colors().fg }}
                        class="w-1.5 h-1.5 rounded-full"
                      />
                    </If>
                  </View>
                  <Text
                    class={`text-xs ${
                      selected() ? "font-semibold text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {label()}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        {/* Compact live preview: interactive emphasis vs locked semantic status */}
        <View
          testID="appearance-accent-preview"
          style={G2}
          class="rounded-[10px] bg-background border border-border px-3 py-2 flex-row items-center justify-between gap-3 flex-wrap"
        >
          <View class="flex-row items-center gap-2">
            <View class="h-6 px-2.5 rounded-sm bg-primary items-center justify-center">
              <Text class="text-xs font-medium text-primary-foreground">
                {copy().accentPreviewPrimary}
              </Text>
            </View>
            <View class="w-7 h-4 rounded-full bg-primary p-0.5 items-end justify-center">
              <View class="w-3 h-3 rounded-full bg-primary-foreground" />
            </View>
            <ToneBadge label={copy().accentPreviewBadge} tone="accent" />
          </View>
          <View class="flex-row items-center gap-1.5">
            <View class="w-2 h-2 rounded-full bg-added" />
            <View class="w-2 h-2 rounded-full bg-warning" />
            <View class="w-2 h-2 rounded-full bg-destructive" />
            <Text class="text-xs text-ink-tertiary">
              {copy().accentPreviewSemantic}
            </Text>
          </View>
        </View>
      </View>

      {/* Layer 2: Active Theme Pack Plugin Summary */}
      <View
        testID="appearance-theme-pack-row"
        class="min-h-[56px] px-4 py-3 flex-row items-center justify-between gap-4 flex-wrap"
      >
        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
          <SettingsRowIconBadge name="blocks" />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text class="text-base font-medium text-foreground">
                {copy().themePackLabel}
              </Text>
              <View
                testID="appearance-active-theme-pack-badge"
                style={G2}
                class="flex-row items-center gap-1.5 px-2 py-0.5 rounded-full bg-tint-field"
              >
                <View class="flex-row items-center gap-1">
                  <Each of={[...activePackSpec().previewSwatches]} key={(hex, idx) => `${idx}-${hex}`}>
                    {(hex) => (
                      <View
                        style={{ backgroundColor: hex() }}
                        class="w-2.5 h-2.5 rounded-full border border-border"
                      />
                    )}
                  </Each>
                </View>
                <Text class="text-xs font-medium text-foreground">{activePackName()}</Text>
              </View>
            </View>
            <Text class="text-xs text-ink-tertiary">
              {copy().themePackHint}
            </Text>
          </View>
        </View>

        <ToneButton
          variant="secondary"
          size="sm"
          label={copy().themePackManage}
          testID="appearance-open-theme-plugins-btn"
          onPress={() =>
            navigate("settings", { settingsSection: "plugins", anchor: "theme" })
          }
        >
          <ToneIcon name="chevron-right" size={13} class="tint-foreground" />
        </ToneButton>
      </View>
    </SettingsGroupCard>
  );
}
