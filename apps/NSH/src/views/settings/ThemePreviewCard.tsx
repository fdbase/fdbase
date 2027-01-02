/**
 * ThemePreviewCard — App Store-style miniature window swatch card for Tone UI themes.
 *
 * Uses each theme's real `paletteSwatches` hex tokens to render a crisp miniature macOS
 * workspace window preview + swatch dots + single apply/active action.
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`, zero nested Buttons).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { G2, MOTION, ToneIcon } from "../../ui";

export interface ThemePreviewCardProps {
  item: StorePluginItem;
  onSelect: (item: StorePluginItem) => void;
  onApplyTheme: (item: StorePluginItem) => void;
}

interface MiniPalette {
  bg: string;
  surface: string;
  border: string;
  ink: string;
  accent: string;
}

function resolveMiniPalette(item: StorePluginItem): MiniPalette {
  const swatches = item.paletteSwatches ?? [];
  const find = (tokens: string[], fallback: string): string => {
    for (const token of tokens) {
      const hit = swatches.find((s) => s.token.toLowerCase().includes(token));
      if (hit?.hex) return hit.hex;
    }
    return fallback;
  };
  const isDark = item.slug.includes("obsidian") || item.slug.includes("dark");
  return {
    bg: find(["--background", "background", "canvas"], isDark ? "#0D0E12" : "#F6F7F9"),
    surface: find(["--surface", "--panel", "surface", "card"], isDark ? "#16181F" : "#FFFFFF"),
    border: find(["--border", "border"], isDark ? "#262934" : "#E4E6EC"),
    ink: find(["--foreground", "foreground", "ink"], isDark ? "#F2F3F7" : "#14151A"),
    accent: find(["--accent", "--primary", "cobalt", "accent"], "#3B82F6"),
  };
}

export function ThemePreviewCard(props: ThemePreviewCardProps): JSX.Element {
  const palette = () => resolveMiniPalette(props.item);
  const swatches = () => (props.item.paletteSwatches ?? []).slice(0, 4);
  const isActive = () => Boolean(props.item.isActiveTheme);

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
      {/* Top interactive miniature window preview */}
      <Button
        testID={`plugin-card-open-${props.item.slug}`}
        accessibilityLabel={props.item.title}
        style={MOTION.press}
        onPress={() => props.onSelect(props.item)}
        class="w-full p-3 pb-2.5 gap-2.5 bg-transparent"
      >
        <View
          style={{
            ...G2,
            backgroundColor: palette().bg,
            borderColor: palette().border,
          }}
          class="w-full h-[96px] rounded-[10px] border p-2.5 flex-row gap-2 overflow-hidden"
        >
          {/* Mini sidebar */}
          <View
            style={{
              backgroundColor: palette().surface,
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

          {/* Mini content canvas */}
          <View class="flex-1 h-full justify-between py-0.5">
            <View class="gap-1">
              <View style={{ backgroundColor: palette().ink }} class="h-1.5 w-[44%] rounded-full opacity-80" />
              <View style={{ backgroundColor: palette().border }} class="h-1 w-[72%] rounded-full" />
            </View>

            <View class="flex-row gap-1.5 flex-1 pt-2">
              <View
                style={{
                  backgroundColor: palette().surface,
                  borderColor: palette().border,
                }}
                class="flex-1 rounded-[6px] border p-1.5 justify-end"
              >
                <View style={{ backgroundColor: palette().accent }} class="h-1 w-[50%] rounded-full" />
              </View>
              <View
                style={{
                  backgroundColor: palette().surface,
                  borderColor: palette().border,
                }}
                class="flex-1 rounded-[6px] border p-1.5 justify-end"
              >
                <View style={{ backgroundColor: palette().border }} class="h-1 w-[64%] rounded-full" />
              </View>
            </View>
          </View>
        </View>

        <View class="w-full gap-0.5">
          <Text class="text-base font-semibold text-foreground truncate">
            {props.item.title}
          </Text>
          <Text class="text-xs text-ink-secondary truncate">
            {props.item.tagline}
          </Text>
        </View>
      </Button>

      {/* Bottom meta bar: palette dots + single apply/active action */}
      <View class="px-3 pb-3 pt-0.5 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <Each of={swatches()} key={(s) => s.token}>
            {(swatch) => (
              <View
                style={{ backgroundColor: swatch().hex }}
                class="w-3 h-3 rounded-full border border-border"
              />
            )}
          </Each>
        </View>

        <If
          when={isActive()}
          else={
            <Button
              testID={`plugin-apply-theme-${props.item.slug}`}
              accessibilityLabel={`${t("settings.plugins.action.applyTheme")} ${props.item.title}`}
              style={MOTION.press}
              onPress={() => props.onApplyTheme(props.item)}
              class="min-h-7 px-2.5 py-0.5 rounded-full bg-tint-field hover:bg-tint-strong items-center justify-center active:scale-[0.97]"
            >
              <Text class="text-xs font-medium text-foreground">
                {t("settings.plugins.action.applyTheme")}
              </Text>
            </Button>
          }
        >
          <View
            testID={`plugin-theme-active-${props.item.slug}`}
            class="flex-row items-center gap-1 px-2 py-0.5 rounded-full bg-tint-strong"
          >
            <ToneIcon name="check" size={11} class="tint-foreground" />
            <Text class="text-xs font-medium text-foreground">
              {t("settings.plugins.action.activeTheme")}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}
