/**
 * TypographySettingsPane — Dedicated, calm Typography settings page (Tone UI v1.3):
 * - Header with on-demand `Reset` button shown only when preferences differ from defaults
 * - Top editorial, zero-jargon live specimen card (`TypographyLivePreviewCard`)
 * - Section 1: Interface Font Size slider + spacious 3-column fixed-slot Font Gallery (zero truncation)
 * - Section 2: Reading & Weight — `ToneSegmented` line density + Body/Heading weight sliders
 * - Section 3: Code & Terminal — `ToneSegmented` monospace family + Code/Terminal size sliders
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import { resetTypographyPrefs, setTypographyPrefs, typographyPrefs } from "../../lib/store";
import {
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
  HEADING_FONT_WEIGHT_MAX,
  HEADING_FONT_WEIGHT_MIN,
  isDefaultTypography,
  type LineHeightPreset,
  type MonoFontPreset,
  resolveSansFontFamily,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  UI_FONT_PRESET_OPTIONS,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  UI_FONT_WEIGHT_MAX,
  UI_FONT_WEIGHT_MIN,
  type UiFontPreset,
  type UiFontPresetOption,
} from "../../lib/typography";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneButton,
  ToneIcon,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSlider,
} from "../../ui";
import {
  SettingsGroupCard,
  SettingsPageHeader,
  SettingsRowIconBadge,
  SettingsSectionHeading,
} from "./SettingsPrimitives";
import { settingsHighlightAnchor } from "./settingsSearchIndex";
import { TypographyLivePreviewCard } from "./TypographyLivePreviewCard";

const FONT_GALLERY_COLUMNS = 3;

interface FixedGridRow<T> {
  key: string;
  slots: (T | null)[];
}

function chunkFixedColumns<T>(
  items: readonly T[],
  columns: number,
  keyOf: (item: T) => string,
): FixedGridRow<T>[] {
  const rows: FixedGridRow<T>[] = [];
  for (let i = 0; i < items.length; i += columns) {
    const slots: (T | null)[] = [];
    for (let c = 0; c < columns; c++) {
      slots.push(items[i + c] ?? null);
    }
    rows.push({ key: keyOf(items[i]), slots });
  }
  return rows;
}

const SANS_NOTE_KEYS: Record<UiFontPreset, MessageKey> = {
  misans: "settings.typography.sans.misansNote",
  harmony: "settings.typography.sans.harmonyNote",
  oppo: "settings.typography.sans.oppoNote",
  system: "settings.typography.sans.systemNote",
  mono: "settings.typography.sans.monoNote",
};

function weightLabel(weight: number): string {
  const key = `settings.typography.weight.${weight}` as MessageKey;
  return `${weight} · ${t(key)}`;
}

export function TypographySettingsPane(): JSX.Element {
  const fontGalleryRows = chunkFixedColumns(
    UI_FONT_PRESET_OPTIONS,
    FONT_GALLERY_COLUMNS,
    (opt) => opt.value,
  );

  const lineHeightItems = (): readonly ToneSegmentedItem<LineHeightPreset>[] => [
    { value: "compact", label: t("settings.typography.lineHeight.compact"), testID: "typography-lh-compact" },
    { value: "normal", label: t("settings.typography.lineHeight.normal"), testID: "typography-lh-normal" },
    { value: "relaxed", label: t("settings.typography.lineHeight.relaxed"), testID: "typography-lh-relaxed" },
    { value: "loose", label: t("settings.typography.lineHeight.loose"), testID: "typography-lh-loose" },
  ];

  const monoFamilyItems = (): readonly ToneSegmentedItem<MonoFontPreset>[] => [
    { value: "bundled", label: t("settings.typography.mono.bundled"), testID: "typography-mono-opt-bundled" },
    { value: "system", label: t("settings.typography.mono.system"), testID: "typography-mono-opt-system" },
  ];

  const renderFontTile = (opt: UiFontPresetOption): JSX.Element => {
    const isSelected = () => typographyPrefs().sansFamily === opt.value;
    const stack = resolveSansFontFamily(opt.value);

    return (
      <Button
        testID={opt.testID}
        accessibilityLabel={t(opt.labelKey)}
        style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
        onPress={() => setTypographyPrefs({ sansFamily: opt.value })}
        class={`flex-1 min-w-0 rounded-[12px] border px-4 py-3.5 gap-2.5 items-stretch active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
          isSelected()
            ? "border-foreground bg-tint-strong"
            : "border-border bg-background/60 hover:bg-tint-field hover:border-outline"
        }`}
      >
        <View class="flex-row items-start justify-between gap-2">
          <Text
            style={{ fontFamily: stack }}
            class="text-xl font-semibold text-foreground"
          >
            Aa 永
          </Text>
          <If when={isSelected()}>
            <View class="w-4 h-4 rounded-full bg-foreground items-center justify-center shrink-0">
              <ToneIcon name="check" size={10} class="tint-background" />
            </View>
          </If>
        </View>

        <View class="gap-0.5 items-start min-w-0">
          <Text class="text-sm font-medium text-foreground">
            {t(opt.labelKey)}
          </Text>
          <Text class="text-xs text-ink-tertiary">
            {t(SANS_NOTE_KEYS[opt.value])}
          </Text>
        </View>
      </Button>
    );
  };

  return (
    <View testID="typography-settings-pane" class="gap-7">
      <SettingsPageHeader
        title={t("settings.nav.typography")}
        actions={
          <If when={!isDefaultTypography(typographyPrefs())}>
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.typography.reset")}
              testID="typography-reset-btn"
              onPress={() => resetTypographyPrefs()}
            />
          </If>
        }
      />

      {/* Top Editorial Live Specimen */}
      <TypographyLivePreviewCard />

      {/* Section 1: Interface Font & Size */}
      <View class="gap-2.5">
        <SettingsSectionHeading title={t("settings.typography.group.interface")} />
        <SettingsGroupCard highlighted={settingsHighlightAnchor() === "typography-interface"}>
          <View
            testID="typography-ui-size-row"
            class="min-h-[56px] px-4 py-3.5 border-b border-border flex-row items-center justify-between gap-4"
          >
            <View class="flex-row items-center gap-2.5 min-w-0">
              <SettingsRowIconBadge name="sliders-horizontal" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.uiFontSize")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().uiFontSize}
              min={UI_FONT_SIZE_MIN}
              max={UI_FONT_SIZE_MAX}
              step={1}
              accessibilityLabel={t("settings.typography.uiFontSizeA11y")}
              testID="typography-ui-size-slider"
              valueLabel={`${typographyPrefs().uiFontSize}px`}
              onChange={(next) => setTypographyPrefs({ uiFontSize: next })}
            />
          </View>

          <View class="px-4 py-4 gap-3.5">
            <View class="flex-row items-center gap-2.5">
              <SettingsRowIconBadge name="type" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.sansFamily")}
              </Text>
            </View>

            <View
              testID="typography-sans-select"
              accessibilityLabel={t("settings.typography.sansFamilyA11y")}
              class="gap-2.5"
            >
              <Each of={fontGalleryRows} key={(row) => row.key}>
                {(row) => (
                  <View class="flex-row items-stretch gap-2.5">
                    <Each
                      of={row().slots.map((slot, idx) => ({
                        slot,
                        key: slot ? slot.value : `${row().key}-empty-${idx}`,
                      }))}
                      key={(cell) => cell.key}
                    >
                      {(cell) => (
                        <If
                          when={cell().slot !== null}
                          else={<View class="flex-1 min-w-0" />}
                        >
                          {cell().slot ? renderFontTile(cell().slot!) : <View class="flex-1 min-w-0" />}
                        </If>
                      )}
                    </Each>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </SettingsGroupCard>
      </View>

      {/* Section 2: Reading & Weight */}
      <View class="gap-2.5">
        <SettingsSectionHeading title={t("settings.typography.group.reading")} />
        <SettingsGroupCard highlighted={settingsHighlightAnchor() === "typography-reading"}>
          <View class="min-h-[54px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5 min-w-0">
              <SettingsRowIconBadge name="align-left" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.lineHeight")}
              </Text>
            </View>
            <ToneSegmented
              items={lineHeightItems()}
              value={() => typographyPrefs().lineHeight}
              accessibilityLabel={t("settings.typography.lineHeightA11y")}
              testID="typography-line-height-select"
              onChange={(preset) => setTypographyPrefs({ lineHeight: preset })}
            />
          </View>

          <View class="min-h-[54px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5 min-w-0">
              <SettingsRowIconBadge name="heading-2" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.bodyWeight")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().uiFontWeight}
              min={UI_FONT_WEIGHT_MIN}
              max={UI_FONT_WEIGHT_MAX}
              step={50}
              accessibilityLabel={t("settings.typography.bodyWeightA11y")}
              testID="typography-body-weight-slider"
              valueLabel={weightLabel(typographyPrefs().uiFontWeight)}
              onChange={(next) => setTypographyPrefs({ uiFontWeight: next })}
            />
          </View>

          <View class="min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5 min-w-0">
              <SettingsRowIconBadge name="heading-1" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.headingWeight")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().headingFontWeight}
              min={HEADING_FONT_WEIGHT_MIN}
              max={HEADING_FONT_WEIGHT_MAX}
              step={50}
              accessibilityLabel={t("settings.typography.headingWeightA11y")}
              testID="typography-heading-weight-slider"
              valueLabel={weightLabel(typographyPrefs().headingFontWeight)}
              onChange={(next) => setTypographyPrefs({ headingFontWeight: next })}
            />
          </View>
        </SettingsGroupCard>
      </View>

      {/* Section 3: Code & Terminal */}
      <View class="gap-2.5">
        <SettingsSectionHeading title={t("settings.typography.group.code")} />
        <SettingsGroupCard highlighted={settingsHighlightAnchor() === "typography-code"}>
          <View class="min-h-[54px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5 min-w-0">
              <SettingsRowIconBadge name="code" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.monoFamily")}
              </Text>
            </View>
            <ToneSegmented
              items={monoFamilyItems()}
              value={() => typographyPrefs().monoFamily}
              accessibilityLabel={t("settings.typography.monoFamilyA11y")}
              testID="typography-mono-select"
              onChange={(preset) => setTypographyPrefs({ monoFamily: preset })}
            />
          </View>

          <View class="min-h-[54px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5 min-w-0">
              <SettingsRowIconBadge name="file-text" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.codeFontSize")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().codeFontSize}
              min={CODE_FONT_SIZE_MIN}
              max={CODE_FONT_SIZE_MAX}
              step={1}
              accessibilityLabel={t("settings.typography.codeFontSizeA11y")}
              testID="typography-code-size-slider"
              valueLabel={`${typographyPrefs().codeFontSize}px`}
              onChange={(next) => setTypographyPrefs({ codeFontSize: next })}
            />
          </View>

          <View class="min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5 min-w-0">
              <SettingsRowIconBadge name="terminal" />
              <Text class="text-base font-medium text-foreground">
                {t("settings.typography.terminalFontSize")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().terminalFontSize}
              min={TERMINAL_FONT_SIZE_MIN}
              max={TERMINAL_FONT_SIZE_MAX}
              step={1}
              accessibilityLabel={t("settings.typography.terminalFontSizeA11y")}
              testID="typography-terminal-size-slider"
              valueLabel={`${typographyPrefs().terminalFontSize}px`}
              onChange={(next) => setTypographyPrefs({ terminalFontSize: next })}
            />
          </View>
        </SettingsGroupCard>
      </View>
    </View>
  );
}
