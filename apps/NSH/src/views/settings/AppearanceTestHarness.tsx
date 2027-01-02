import { mount, Scroll, Text, View } from "nsh";
import {
  accentColor,
  activeRoute,
  activeRouteParams,
  activeThemePreset,
  applyStoreTheme,
  resetAccentColor,
  resetTypographyPrefs,
  typographyPrefs,
} from "../../lib/store";
import { AppearanceSettingsPane } from "./AppearanceAndDiagnosticsPane";
import { TypographySettingsPane } from "./TypographySettingsPane";

resetTypographyPrefs();
resetAccentColor();
applyStoreTheme("tone-paper-light");

mount(() => (
  <View class="flex-1 bg-background font-sans p-4 gap-3">
    <Text testID="probe-normal" class="text-base font-normal text-foreground">
      probe-normal
    </Text>
    <Text testID="probe-semibold" class="text-xl font-semibold text-foreground">
      probe-semibold
    </Text>
    <Text testID="probe-state" class="text-xs text-ink-tertiary">
      {`size:${typographyPrefs().uiFontSize}|bw:${typographyPrefs().uiFontWeight}|hw:${typographyPrefs().headingFontWeight}|lh:${typographyPrefs().lineHeight}|sans:${typographyPrefs().sansFamily}|mono:${typographyPrefs().monoFamily}`}
    </Text>
    <Text testID="probe-theme-state" class="text-xs text-ink-tertiary">
      {`pack:${activeThemePreset()}|accent:${accentColor()}|route:${activeRoute()}:${activeRouteParams().settingsSection ?? ""}:${activeRouteParams().anchor ?? ""}`}
    </Text>
    <Scroll class="flex-1" contentClass="gap-6">
      <AppearanceSettingsPane />
      <TypographySettingsPane />
    </Scroll>
  </View>
));
