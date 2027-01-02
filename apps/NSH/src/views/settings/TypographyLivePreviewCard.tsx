/**
 * TypographyLivePreviewCard — Live 4-tier typography hierarchy preview
 * (Title / Body / Secondary / Meta + Code) synced with `typographyPrefs()`.
 */
import { type JSX, Text, View } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import {
  resolveMonoFontFamily,
  resolvePreviewLineHeight,
  resolveSansFontFamily,
} from "../../lib/typography";
import { ToneBadge } from "../../ui";
import { G2 } from "../agent/motionPresets";

export function TypographyLivePreviewCard(): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const uiSize = () => typographyPrefs().uiFontSize;
  const titlePx = () => Math.max(14, uiSize() + 2);
  const secondaryPx = () => Math.max(11, uiSize() - 1);
  const metaPx = () => Math.max(10, uiSize() - 2);
  const sansFamily = () => resolveSansFontFamily(typographyPrefs().sansFamily);

  return (
    <View class="p-4">
      <View
        style={G2}
        testID="typography-preview"
        class="rounded-[12px] bg-background border border-border p-3.5 gap-2.5"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-sm font-medium text-ink-tertiary">
            {t("settings.typography.previewLabel")}
          </Text>
          <Text
            testID="typography-preview-scale-summary"
            class="text-xs font-mono text-ink-tertiary tabular-nums"
          >
            {`${titlePx()} / ${uiSize()} / ${secondaryPx()} / ${metaPx()}px`}
          </Text>
        </View>

        <View class="gap-0.5">
          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
            {`${isEn() ? "Title" : "标题"} · text-lg (${titlePx()}px)`}
          </Text>
          <Text
            testID="typography-preview-heading"
            style={{
              fontFamily: sansFamily(),
              fontWeight: typographyPrefs().headingFontWeight,
            }}
            class="text-lg text-foreground"
          >
            {t("settings.typography.previewHeading")}
          </Text>
        </View>

        <View class="gap-0.5">
          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
            {`${isEn() ? "Body" : "正文"} · text-base (${uiSize()}px)`}
          </Text>
          <Text
            testID="typography-preview-body"
            style={{
              fontFamily: sansFamily(),
              fontWeight: typographyPrefs().uiFontWeight,
            }}
            class="text-base text-ink-secondary"
          >
            {t("settings.typography.previewBody")}
          </Text>
        </View>

        <View class="gap-0.5">
          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
            {`${isEn() ? "Secondary" : "次要"} · text-sm (${secondaryPx()}px)`}
          </Text>
          <Text
            testID="typography-preview-secondary"
            style={{
              fontFamily: sansFamily(),
              fontWeight: typographyPrefs().uiFontWeight,
            }}
            class="text-sm text-ink-secondary"
          >
            {isEn()
              ? "Personal Space · Settings helper text, tooltips & secondary metadata"
              : "个人空间 · 工具栏路径、提示文案与次要辅助说明"}
          </Text>
        </View>

        <View class="flex-row items-center justify-between gap-2 flex-wrap pt-0.5">
          <Text
            testID="typography-preview-meta"
            style={{ fontFamily: sansFamily() }}
            class="text-xs text-ink-tertiary tabular-nums"
          >
            {isEn()
              ? `Meta · text-xs (${metaPx()}px) · ⌘K · 12:30 · v1.0`
              : `元信息 · text-xs (${metaPx()}px) · ⌘K · 12:30 · v1.0`}
          </Text>
          <ToneBadge label={isEn() ? "Status Pill" : "状态徽标"} tone="neutral" />
        </View>

        <View style={G2} class="rounded-[8px] bg-code-bg px-2.5 py-1.5">
          <Text
            testID="typography-preview-code"
            style={{
              fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
              fontSize: typographyPrefs().codeFontSize,
              lineHeight: resolvePreviewLineHeight(
                typographyPrefs().codeFontSize,
                typographyPrefs().lineHeight,
              ),
            }}
            class="text-foreground"
          >
            {t("settings.typography.previewCode")}
          </Text>
        </View>
      </View>
    </View>
  );
}
