/**
 * ThemePreviewCard — macOS App Store-style miniature desktop window swatch card
 * for Tone UI Theme Packs.
 *
 * Uses each theme's real `paletteSwatches` hex tokens (`bg`, `sidebar`, `surface`,
 * `border`, `text`, `accent`) to render a crisp miniature workspace window mockup,
 * paired with the theme name, 3 subtle palette swatch dots, and a quiet pill button
 * (`Active` / `Apply` / `Install`).
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested
 * `<Button>` elements) and the Strict Two-Tier UI Weight Charter.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { G2, MOTION, ToneIcon } from "../../ui";

export interface ThemePreviewCardProps {
  item: StorePluginItem;
  busy?: boolean;
  onSelect: (item: StorePluginItem) => void;
  onInstall: (item: StorePluginItem) => void;
  onApplyTheme: (item: StorePluginItem) => void;
}

export interface ThemeMiniPalette {
  bg: string;
  sidebar: string;
  surface: string;
  border: string;
  text: string;
  accent: string;
}

export function resolveThemeMiniPalette(item: StorePluginItem): ThemeMiniPalette {
  const swatches = item.paletteSwatches ?? [];
  const find = (tokens: readonly string[], fallback: string): string => {
    for (const token of tokens) {
      const hit = swatches.find((s) => s.token.toLowerCase().includes(token));
      if (hit?.hex) return hit.hex;
    }
    return fallback;
  };
  const isDark = item.slug.includes("obsidian") || item.slug.includes("dark");
  const bg = find(["--background", "background", "canvas"], isDark ? "#161616" : "#FFFFFF");
  const sidebar = find(["--surface", "--panel", "surface", "chrome"], isDark ? "#0D0D0D" : "#F6F6F6");
  const surface = isDark ? "#1F2024" : "#FFFFFF";
  const border = find(["--border", "border"], isDark ? "#262626" : "#E5E6E8");
  const text = find(["--text", "--foreground", "ink"], isDark ? "#F5F5F5" : "#1B1D21");
  const accent = find(["--accent", "--primary", "accent"], isDark ? "#FFFFFF" : "#1B1D21");
  return { bg, sidebar, surface, border, text, accent };
}

export function ThemePreviewCard(props: ThemePreviewCardProps): JSX.Element {
  const palette = () => resolveThemeMiniPalette(props.item);
  const swatchDots = () => {
    const p = palette();
    return [
      { key: "bg", hex: p.bg },
      { key: "sidebar", hex: p.sidebar },
      { key: "accent", hex: p.accent },
    ];
  };
  const isActive = () => Boolean(props.item.isActiveTheme);
  const isInstalled = () => Boolean(props.item.installed);

  return (
    <View
      testID={`plugin-card-${props.item.slug}`}
      style={G2}
      class={`flex-1 min-w-0 rounded-[14px] border overflow-hidden ${
        isActive()
          ? "border-foreground/45 bg-surface"
          : "border-border bg-surface hover:border-outline"
      }`}
    >
      {/* Clickable Card Body -> Opens Theme Detail View */}
      <Button
        testID={`plugin-card-open-${props.item.slug}`}
        accessibilityLabel={props.item.title}
        style={MOTION.press}
        onPress={() => props.onSelect(props.item)}
        class="w-full p-3 pb-2 gap-2.5 items-stretch bg-transparent"
      >
        {/* Miniature Desktop Window Mockup */}
        <View
          style={{
            ...G2,
            backgroundColor: palette().bg,
            borderColor: palette().border,
          }}
          class="w-full h-[104px] rounded-[10px] border p-2 flex-row gap-2 overflow-hidden"
        >
          {/* Mini Window Sidebar */}
          <View
            style={{
              backgroundColor: palette().sidebar,
              borderColor: palette().border,
            }}
            class="w-[30%] h-full rounded-[6px] border p-1.5 justify-between"
          >
            <View class="flex-row items-center gap-1">
              <View style={{ backgroundColor: palette().border }} class="w-1.5 h-1.5 rounded-full" />
              <View style={{ backgroundColor: palette().border }} class="w-1.5 h-1.5 rounded-full" />
              <View style={{ backgroundColor: palette().border }} class="w-1.5 h-1.5 rounded-full" />
            </View>
            <View class="gap-1">
              <View style={{ backgroundColor: palette().accent }} class="h-1.5 w-[78%] rounded-full" />
              <View style={{ backgroundColor: palette().border }} class="h-1 w-[62%] rounded-full" />
              <View style={{ backgroundColor: palette().border }} class="h-1 w-[70%] rounded-full" />
            </View>
            <View style={{ backgroundColor: palette().border }} class="h-1 w-[46%] rounded-full" />
          </View>

          {/* Mini Content Canvas */}
          <View class="flex-1 h-full justify-between py-0.5">
            <View class="gap-1">
              <View
                style={{ backgroundColor: palette().text, opacity: 0.8 }}
                class="h-1.5 w-[46%] rounded-full"
              />
              <View style={{ backgroundColor: palette().border }} class="h-1 w-[74%] rounded-full" />
            </View>

            <View class="flex-row gap-1.5 flex-1 pt-2">
              <View
                style={{
                  backgroundColor: palette().surface,
                  borderColor: palette().border,
                }}
                class="flex-1 rounded-[6px] border p-1.5 justify-between"
              >
                <View style={{ backgroundColor: palette().border }} class="h-1 w-[60%] rounded-full" />
                <View style={{ backgroundColor: palette().accent }} class="h-1 w-[48%] rounded-full" />
              </View>
              <View
                style={{
                  backgroundColor: palette().surface,
                  borderColor: palette().border,
                }}
                class="flex-1 rounded-[6px] border p-1.5 justify-between"
              >
                <View style={{ backgroundColor: palette().border }} class="h-1 w-[52%] rounded-full" />
                <View style={{ backgroundColor: palette().border }} class="h-1 w-[68%] rounded-full" />
              </View>
            </View>
          </View>
        </View>

        <View class="w-full items-start">
          <Text class="text-base font-medium text-foreground truncate w-full">
            {props.item.title}
          </Text>
        </View>
      </Button>

      {/* Bottom Meta Row: 3 Subtle Swatch Dots + Quiet Action Pill (Sibling, Zero Nested Buttons) */}
      <View class="px-3 pb-3 pt-0.5 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <Each of={swatchDots()} key={(dot) => dot.key}>
            {(dot) => (
              <View
                style={{ backgroundColor: dot().hex }}
                class="w-3 h-3 rounded-full border border-border"
              />
            )}
          </Each>
        </View>

        <If
          when={isActive()}
          else={
            <If
              when={isInstalled()}
              else={
                <Button
                  testID={`plugin-install-${props.item.slug}`}
                  disabled={Boolean(props.busy)}
                  accessibilityLabel={`${t("settings.plugins.locale.install")} ${props.item.title}`}
                  style={MOTION.press}
                  onPress={() => props.onInstall(props.item)}
                  class="min-h-7 px-2.5 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center active:scale-[0.97]"
                >
                  <Text class="text-xs text-foreground">
                    {t("settings.plugins.locale.install")}
                  </Text>
                </Button>
              }
            >
              <Button
                testID={`plugin-apply-theme-${props.item.slug}`}
                accessibilityLabel={`${t("settings.plugins.action.applyTheme")} ${props.item.title}`}
                style={MOTION.press}
                onPress={() => props.onApplyTheme(props.item)}
                class="min-h-7 px-2.5 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center active:scale-[0.97]"
              >
                <Text class="text-xs text-foreground">
                  {t("settings.plugins.action.applyTheme")}
                </Text>
              </Button>
            </If>
          }
        >
          <View
            testID={`plugin-theme-active-${props.item.slug}`}
            class="min-h-7 flex-row items-center gap-1 px-2.5 py-0.5 rounded-full bg-tint-strong"
          >
            <ToneIcon name="check" size={11} class="tint-foreground" />
            <Text class="text-xs text-foreground">
              {t("settings.plugins.action.activeTheme")}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}
