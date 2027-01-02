/**
 * LocalePackDetailSection — Editorial Tone UI v1.3 specimen & coverage preview
 * rendered inside `PluginDetailView` for G0 declarative Language Pack plugins.
 */
import { type JSX, Text, View } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import { formatPackageBytes } from "../../lib/pluginCatalog";
import type { StoreLocalePackMeta } from "../../lib/pluginLocaleCatalog";
import { ToneIcon } from "../../ui";
import { G2 } from "../agent/motionPresets";
import { SettingsHiddenDetail } from "./SettingsVisualCards";

export interface LocalePackDetailSectionProps {
  pack: StoreLocalePackMeta;
}

export function LocalePackDetailSection(props: LocalePackDetailSectionProps): JSX.Element {
  const clampedPercent = () => Math.min(100, Math.max(0, props.pack.coveragePercent));
  const isZh = () => {
    const loc = resolvedLocale();
    return loc === "zh-CN" || loc === "zh-TW" || loc.toLowerCase().startsWith("zh");
  };

  return (
    <View testID="plugin-detail-locale-section" class="gap-4">
      {/* Editorial Specimen & Script Monogram Card */}
      <View
        style={G2}
        testID="plugin-detail-locale-specimen"
        class="rounded-lg bg-surface border border-border p-5 gap-4"
      >
        <View class="flex-row items-center gap-4">
          <View
            style={G2}
            class={`w-14 h-14 rounded-lg border items-center justify-center shrink-0 ${
              props.pack.isActive
                ? "bg-foreground border-foreground"
                : "bg-tint-field border-border"
            }`}
          >
            <Text
              testID="plugin-detail-locale-glyph"
              class={`text-2xl font-semibold ${
                props.pack.isActive ? "text-background" : "text-foreground"
              }`}
            >
              {props.pack.scriptGlyph}
            </Text>
          </View>

          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-xl font-semibold text-foreground truncate">
              {props.pack.specimen}
            </Text>
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text class="text-sm text-ink-secondary">{props.pack.nativeName}</Text>
              <If when={props.pack.englishName !== props.pack.nativeName}>
                <Text class="text-xs text-ink-tertiary">·</Text>
                <Text class="text-sm text-ink-tertiary">{props.pack.englishName}</Text>
              </If>
              <Text class="text-xs text-ink-tertiary">·</Text>
              <Text
                testID="plugin-detail-locale-bcp47"
                class="text-xs font-mono text-ink-secondary"
              >
                {props.pack.bcp47}
              </Text>
            </View>
          </View>
        </View>

        {/* Translation Coverage Bar */}
        <View testID="plugin-detail-locale-coverage" class="gap-2">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-xs font-medium text-foreground">
              {t("settings.plugins.locale.coverage", { percent: clampedPercent() })}
            </Text>
            <Text class="text-xs font-mono text-ink-secondary tabular-nums">
              {t("settings.plugins.locale.entriesCount", { count: props.pack.entriesCount })}
            </Text>
          </View>
          <View class="h-1.5 w-full rounded-full bg-tint-field overflow-hidden">
            <View
              style={{ width: `${clampedPercent()}%` }}
              class="h-full rounded-full bg-foreground"
            />
          </View>
        </View>

        {/* Declarative Pack Metadata */}
        <View class="border-t border-border pt-3 gap-2">
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-xs text-ink-tertiary">Plugin ID</Text>
            <Text class="text-xs font-mono text-foreground">{props.pack.pluginId}</Text>
          </View>
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-xs text-ink-tertiary">BCP 47</Text>
            <Text class="text-xs font-mono text-foreground">{props.pack.bcp47}</Text>
          </View>
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-xs text-ink-tertiary">Schema</Text>
            <Text class="text-xs font-mono text-foreground">fdbase.locale.pack/v1</Text>
          </View>
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-xs text-ink-tertiary">
              {t("settings.plugins.detail.packageSize")}
            </Text>
            <Text class="text-xs font-mono text-foreground tabular-nums">
              {formatPackageBytes(props.pack.sizeBytes)}
            </Text>
          </View>
          <If when={Boolean(props.pack.downloadUrl)}>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-ink-tertiary">
                {isZh() ? "官方仓库源" : "Repository URL"}
              </Text>
              <SettingsHiddenDetail
                testID="plugin-detail-locale-source-url"
                label={isZh() ? "官方 HTTPS 源" : "Official HTTPS Source"}
                value={props.pack.downloadUrl ?? ""}
                icon="globe"
              />
            </View>
          </If>
          <If when={Boolean(props.pack.sha256)}>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-ink-tertiary">SHA-256</Text>
              <SettingsHiddenDetail
                testID="plugin-detail-locale-sha256"
                label={
                  props.pack.sha256
                    ? `${props.pack.sha256.slice(0, 12)}…`
                    : "SHA-256"
                }
                value={props.pack.sha256 ?? ""}
                icon="shield"
              />
            </View>
          </If>
          <If when={Boolean(props.pack.installed && props.pack.filePath)}>
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-xs text-ink-tertiary">
                {isZh() ? "本地路径" : "Disk Path"}
              </Text>
              <SettingsHiddenDetail
                testID="plugin-detail-locale-filepath"
                label={isZh() ? "本地语言包文件" : "Local Pack File"}
                value={props.pack.filePath ?? ""}
                icon="folder"
              />
            </View>
          </If>
        </View>
      </View>

      {/* Last Remaining Language Safety Guard Hint */}
      <If when={props.pack.installed && !props.pack.canUninstall}>
        <View
          style={G2}
          testID="plugin-detail-locale-guard"
          class="rounded-lg bg-tint-field border border-border px-4 py-3 flex-row items-center gap-2.5"
        >
          <ToneIcon name="info" size={14} class="tint-ink-secondary" />
          <Text class="flex-1 text-xs text-ink-secondary">
            {t("settings.plugins.locale.lastLocaleGuard")}
          </Text>
        </View>
      </If>
    </View>
  );
}
