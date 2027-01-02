/**
 * TypographyLivePreviewCard — Calm, editorial, zero-jargon live typography specimen
 * synced instantaneously with `typographyPrefs()`.
 */
import { type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import {
  resolveMonoFontFamily,
  resolvePreviewLineHeight,
  resolveSansFontFamily,
} from "../../lib/typography";
import { G2 } from "../agent/motionPresets";

export function TypographyLivePreviewCard(): JSX.Element {
  const sansFamily = () => resolveSansFontFamily(typographyPrefs().sansFamily);
  const monoFamily = () => resolveMonoFontFamily(typographyPrefs().monoFamily);

  return (
    <View
      style={G2}
      testID="typography-preview"
      class="rounded-[12px] bg-surface border border-border px-6 py-5 gap-3.5"
    >
      <View class="gap-2">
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

        <Text
          testID="typography-preview-body"
          style={{
            fontFamily: sansFamily(),
            fontWeight: typographyPrefs().uiFontWeight,
          }}
          class="text-base text-foreground"
        >
          {t("settings.typography.previewBody")}
        </Text>

        <Text
          testID="typography-preview-caption"
          style={{ fontFamily: sansFamily() }}
          class="text-sm text-ink-secondary"
        >
          {t("settings.typography.previewCaption")}
        </Text>
      </View>

      <View
        style={G2}
        class="rounded-[8px] bg-code-bg border border-border/60 px-3.5 py-2.5"
      >
        <Text
          testID="typography-preview-code"
          style={{
            fontFamily: monoFamily(),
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
  );
}
