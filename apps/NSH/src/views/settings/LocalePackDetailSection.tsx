/**
 * LocalePackDetailSection — Understated book-quote / typographic specimen block
 * rendered inline on the open editorial page of `PluginDetailView` for G0 declarative
 * Language Pack plugins.
 *
 * The full-bleed cultural watercolor cover now lives at the top of `PluginDetailView`,
 * and technical metadata (`Plugin ID`, `BCP 47`, `Schema`, `SHA-256`, `Repository URL`,
 * `Disk Path`) lives cleanly in `PluginDetailColophon` at the foot of the page.
 */
import { type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import type { StoreLocalePackMeta } from "../../lib/pluginLocaleCatalog";
import { ToneIcon } from "../../ui";

export interface LocalePackDetailSectionProps {
  pack: StoreLocalePackMeta;
}

function formatEditorialGreeting(specimen: string, locale: string): string {
  const trimmed = specimen.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("「") ||
    trimmed.startsWith("“") ||
    trimmed.startsWith("\"")
  ) {
    return trimmed;
  }
  const norm = locale.trim().toLowerCase();
  if (norm.startsWith("zh") || norm === "ja" || norm === "ko") {
    return `「${trimmed}」`;
  }
  return `“${trimmed}”`;
}

export function LocalePackDetailSection(props: LocalePackDetailSectionProps): JSX.Element {
  const clampedPercent = () => Math.min(100, Math.max(0, props.pack.coveragePercent));

  return (
    <View testID="plugin-detail-locale-section" class="gap-3 pt-2">
      {/* Understated book-quote / typographic specimen block directly on the open page */}
      <View
        testID="plugin-detail-locale-specimen"
        class="border-l-2 border-border pl-4 py-1 gap-2"
      >
        <View class="flex-row items-center gap-2.5">
          <View class="w-7 h-7 rounded-[6px] bg-tint-field items-center justify-center shrink-0">
            <Text
              testID="plugin-detail-locale-glyph"
              class="text-sm font-medium text-foreground"
            >
              {props.pack.scriptGlyph}
            </Text>
          </View>
          <Text class="text-xl font-medium text-foreground leading-tight flex-1 min-w-0 truncate">
            {formatEditorialGreeting(props.pack.specimen, props.pack.locale)}
          </Text>
        </View>

        <View class="flex-row items-center gap-2 flex-wrap">
          <Text class="text-sm text-ink-secondary">{props.pack.nativeName}</Text>
          <If when={props.pack.englishName !== props.pack.nativeName}>
            <Text class="text-xs text-ink-tertiary">·</Text>
            <Text class="text-sm text-ink-tertiary">{props.pack.englishName}</Text>
          </If>
          <Text class="text-xs text-ink-tertiary">·</Text>
          <Text
            testID="plugin-detail-locale-bcp47"
            class="text-xs font-mono text-ink-tertiary"
          >
            {props.pack.bcp47}
          </Text>
        </View>

        <View
          testID="plugin-detail-locale-coverage"
          class="flex-row items-center gap-2 flex-wrap"
        >
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {`${t("settings.plugins.locale.coverage", { percent: clampedPercent() })} · ${t("settings.plugins.locale.entriesCount", { count: props.pack.entriesCount })}`}
          </Text>
        </View>
      </View>

      {/* Last Remaining Language Safety Guard Hint (quiet inline editorial note) */}
      <If when={props.pack.installed && !props.pack.canUninstall}>
        <View
          testID="plugin-detail-locale-guard"
          class="flex-row items-center gap-2 pt-1"
        >
          <ToneIcon name="info" size={13} class="tint-ink-tertiary shrink-0" />
          <Text class="flex-1 text-xs text-ink-tertiary">
            {t("settings.plugins.locale.lastLocaleGuard")}
          </Text>
        </View>
      </If>
    </View>
  );
}
