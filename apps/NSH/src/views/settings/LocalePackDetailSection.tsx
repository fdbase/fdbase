/**
 * LocalePackDetailSection — Humanistic cultural postcard banner + specimen & coverage preview
 * rendered inside `PluginDetailView` for G0 declarative Language Pack plugins.
 *
 * Each official language pack opens with a cohesive, politically and religiously neutral
 * cultural heritage postcard (Hall of Prayer eaves, Classical Library colonnade, Jiangnan
 * Garden moon gate, Mount Fuji still lake, Celadon vase & pine) paired with the local greeting,
 * while third-party/community packs render a matching clean editorial specimen card.
 */
import { Image, type ImageAsset, type JSX, Text, View } from "nsh";
import postcardEn from "../../../assets/illustrations/locale-postcard-en.jpg";
import postcardJa from "../../../assets/illustrations/locale-postcard-ja.jpg";
import postcardKo from "../../../assets/illustrations/locale-postcard-ko.jpg";
import postcardZhCn from "../../../assets/illustrations/locale-postcard-zh-cn.jpg";
import postcardZhTw from "../../../assets/illustrations/locale-postcard-zh-tw.jpg";
import { resolvedLocale, t } from "../../lib/i18n";
import { formatPackageBytes } from "../../lib/pluginCatalog";
import type { StoreLocalePackMeta } from "../../lib/pluginLocaleCatalog";
import { ToneIcon } from "../../ui";
import { G2 } from "../agent/motionPresets";
import { SettingsHiddenDetail } from "./SettingsVisualCards";

export interface LocalePackDetailSectionProps {
  pack: StoreLocalePackMeta;
}

interface CulturalPostcardMeta {
  image: ImageAsset;
  landmarkZh: string;
  landmarkEn: string;
}

const CULTURAL_POSTCARDS: Readonly<Record<string, CulturalPostcardMeta>> = {
  "zh-cn": {
    image: postcardZhCn,
    landmarkZh: "祈年飞檐 · 丹檐松影",
    landmarkEn: "Hall of Prayer · Timber Eaves",
  },
  en: {
    image: postcardEn,
    landmarkZh: "古典书阁 · 拱廊晨光",
    landmarkEn: "Classical Library · Colonnade",
  },
  "zh-tw": {
    image: postcardZhTw,
    landmarkZh: "江南园林 · 月洞翠竹",
    landmarkEn: "Jiangnan Garden · Moon Gate",
  },
  ja: {
    image: postcardJa,
    landmarkZh: "富士雪顶 · 静湖淡樱",
    landmarkEn: "Mount Fuji · Still Lake & Blossoms",
  },
  ko: {
    image: postcardKo,
    landmarkZh: "青瓷松月 · 远山云岚",
    landmarkEn: "Celadon Vase · Pine & Moon",
  },
};

function resolveCulturalPostcard(localeId: string): CulturalPostcardMeta | null {
  const key = localeId.trim().toLowerCase();
  return CULTURAL_POSTCARDS[key] ?? null;
}

export function LocalePackDetailSection(props: LocalePackDetailSectionProps): JSX.Element {
  const clampedPercent = () => Math.min(100, Math.max(0, props.pack.coveragePercent));
  const isZh = () => {
    const loc = resolvedLocale();
    return loc === "zh-CN" || loc === "zh-TW" || loc.toLowerCase().startsWith("zh");
  };
  const postcard = () => resolveCulturalPostcard(props.pack.locale);

  return (
    <View testID="plugin-detail-locale-section" class="gap-4">
      {/* Humanistic Cultural Postcard Banner (for official locales) or Clean Specimen Card */}
      <If
        when={postcard() !== null}
        else={
          <View
            style={G2}
            testID="plugin-detail-locale-specimen"
            class="rounded-lg bg-surface border border-border p-5 flex-row items-center gap-4"
          >
            <View
              style={G2}
              class="w-14 h-14 rounded-lg border border-border bg-tint-field items-center justify-center shrink-0"
            >
              <Text
                testID="plugin-detail-locale-glyph"
                class="text-2xl font-medium text-foreground"
              >
                {props.pack.scriptGlyph}
              </Text>
            </View>
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-xl font-medium text-foreground truncate">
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
        }
      >
        <View
          style={{ ...G2, backgroundColor: "#FAF7F2" }}
          testID="plugin-detail-locale-specimen"
          class="rounded-[14px] border border-border overflow-hidden relative min-h-[196px]"
        >
          <Image
            src={postcard()!.image}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
            }}
          />

          {/* Left negative-space editorial overlay (always warm-paper ink contrast) */}
          <View class="relative z-10 w-[56%] min-h-[196px] p-6 justify-between gap-4">
            <View class="flex-row items-center gap-2">
              <View
                style={{
                  backgroundColor: "rgba(36, 41, 52, 0.08)",
                  borderColor: "rgba(36, 41, 52, 0.14)",
                }}
                class="w-8 h-8 rounded-[8px] border items-center justify-center shrink-0"
              >
                <Text
                  testID="plugin-detail-locale-glyph"
                  style={{ color: "#1E222B" }}
                  class="text-sm font-medium"
                >
                  {props.pack.scriptGlyph}
                </Text>
              </View>
              <Text
                testID="plugin-detail-locale-landmark"
                style={{ color: "#525A68" }}
                class="text-xs tracking-wide"
              >
                {isZh() ? postcard()!.landmarkZh : postcard()!.landmarkEn}
              </Text>
            </View>

            <View class="gap-1.5">
              <Text
                style={{ color: "#1A1E26" }}
                class="text-2xl font-medium leading-tight"
              >
                {props.pack.specimen}
              </Text>
              <View class="flex-row items-center gap-2 flex-wrap">
                <Text style={{ color: "#3A414E" }} class="text-sm">
                  {props.pack.nativeName}
                </Text>
                <If when={props.pack.englishName !== props.pack.nativeName}>
                  <Text style={{ color: "#7B8290" }} class="text-xs">·</Text>
                  <Text style={{ color: "#596170" }} class="text-sm">
                    {props.pack.englishName}
                  </Text>
                </If>
                <Text style={{ color: "#7B8290" }} class="text-xs">·</Text>
                <Text
                  testID="plugin-detail-locale-bcp47"
                  style={{ color: "#596170" }}
                  class="text-xs font-mono"
                >
                  {props.pack.bcp47}
                </Text>
              </View>
            </View>
          </View>
        </View>
      </If>

      {/* Coverage & Declarative Pack Metadata Card */}
      <View style={G2} class="rounded-lg bg-surface border border-border p-4 gap-3.5">
        {/* Translation Coverage Bar */}
        <View testID="plugin-detail-locale-coverage" class="gap-2">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-xs text-foreground">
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
