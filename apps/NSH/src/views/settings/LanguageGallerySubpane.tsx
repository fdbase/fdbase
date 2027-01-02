/**
 * LanguageGallerySubpane — Secondary exhibition-style Language Gallery subpane under General Settings.
 *
 * Design goals:
 * - Decouples "Follow System" (policy switch) from the language exhibition wall so the grid stays
 *   cleanly aligned whether 2 or 20+ languages are registered.
 * - Renders compact 4-column fixed-slot language tiles (blank trailing slots preserve tile size
 *   instead of stretching 2 items into oversized banners), each anchored by a monochrome script
 *   specimen glyph (`简`, `En`, `あ`, `한`...) + native endonym + localized greeting specimen.
 * - Instant client-side search across native name, English name, BCP 47 tag, and aliases.
 * - Instant live switch with zero screen-transition shader ghosting.
 */
import { cleanup, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  installedLocales,
  type LocaleMeta,
  localePreference,
  resolvedLocale,
  setLocalePreference,
  systemResolvedLocaleMeta,
  t,
} from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import { SettingsGroupCard, SettingsRowIconBadge } from "./SettingsPrimitives";

export interface LanguageGallerySubpaneProps {
  onBack: () => void;
}

const GALLERY_COLUMNS = 4;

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

function matchesLocaleQuery(loc: LocaleMeta, needle: string): boolean {
  if (!needle) return true;
  const haystack = [
    loc.id,
    loc.bcp47,
    loc.nativeName,
    loc.englishName,
    loc.scriptGlyph,
    loc.specimen,
    ...(loc.searchAliases ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export function LanguageGallerySubpane(props: LanguageGallerySubpaneProps): JSX.Element {
  const query = signal("");

  const stopEsc = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
    props.onBack();
    return true;
  });

  cleanup(() => {
    stopEsc();
  });

  const isSystemMode = () => localePreference() === "system";

  const filteredLocales = (): readonly LocaleMeta[] => {
    const needle = query().trim().toLowerCase();
    return installedLocales().filter((loc) => matchesLocaleQuery(loc, needle));
  };

  const galleryRows = () =>
    chunkFixedColumns(filteredLocales(), GALLERY_COLUMNS, (loc) => loc.id);

  const renderTile = (loc: LocaleMeta): JSX.Element => {
    const isActive = () => resolvedLocale() === loc.id;
    const isSystemMatched = () => isSystemMode() && isActive();

    return (
      <Button
        testID={`language-opt-${loc.id}`}
        accessibilityLabel={`${loc.nativeName} (${loc.bcp47})`}
        style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
        onPress={() => setLocalePreference(loc.id)}
        class={`flex-1 min-w-0 rounded-[12px] border px-3 py-3 gap-2.5 items-stretch active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
          isActive()
            ? isSystemMatched()
              ? "border-foreground/75 bg-tint-strong/80"
              : "border-foreground bg-tint-strong"
            : "border-border bg-surface hover:bg-tint-field hover:border-outline"
        }`}
      >
        {/* Top row: Script specimen monogram + active badge */}
        <View class="flex-row items-start justify-between gap-2">
          <View
            style={G2}
            class={`w-9 h-9 rounded-[9px] items-center justify-center shrink-0 ${
              isActive() ? "bg-foreground" : "bg-tint-field"
            }`}
          >
            <Text
              class={`text-base font-semibold ${
                isActive() ? "text-background" : "text-foreground"
              }`}
            >
              {loc.scriptGlyph}
            </Text>
          </View>

          <If when={isActive()}>
            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={isSystemMatched()}>
                <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
                  <Text class="text-xs font-medium text-ink-secondary">
                    {t("settings.language.autoTag")}
                  </Text>
                </View>
              </If>
              <View class="w-4 h-4 rounded-full bg-foreground items-center justify-center">
                <ToneIcon name="check" size={10} class="tint-background" />
              </View>
            </View>
          </If>
        </View>

        {/* Bottom metadata: native endonym, greeting specimen & BCP 47 code */}
        <View class="gap-0.5 items-start min-w-0">
          <Text class="text-sm font-medium text-foreground truncate max-w-full">
            {loc.nativeName}
          </Text>
          <Text class="text-xs text-ink-secondary truncate max-w-full">
            {loc.specimen}
          </Text>
          <View class="w-full flex-row items-center justify-between gap-1.5 pt-1">
            <Text class="text-xs text-ink-tertiary truncate flex-1 min-w-0">
              {loc.englishName !== loc.nativeName ? loc.englishName : loc.bcp47}
            </Text>
            <If when={loc.englishName !== loc.nativeName}>
              <Text class="text-xs font-mono text-ink-tertiary shrink-0">{loc.bcp47}</Text>
            </If>
          </View>
        </View>
      </Button>
    );
  };

  return (
    <View testID="language-gallery-subpane" class="gap-5">
      {/* Subpane back header */}
      <View class="gap-1.5">
        <Button
          testID="language-gallery-back-btn"
          accessibilityLabel={t("settings.language.backToGeneral")}
          style={resolveMotionStyle(MOTION.hover)}
          onPress={props.onBack}
          class="self-start h-7 px-1.5 -ml-1.5 rounded-sm flex-row items-center gap-1.5 hover:bg-tint-field"
        >
          <ToneIcon name="arrow-left" size={14} class="tint-ink-secondary" />
          <Text class="text-xs font-medium text-ink-secondary">
            {t("settings.language.backToGeneral")}
          </Text>
        </Button>

        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-xl font-semibold text-foreground">
            {t("settings.language.galleryTitle")}
          </Text>
          <ToneBadge
            label={t("settings.language.countBadge", { count: installedLocales().length })}
            tone="neutral"
          />
        </View>
      </View>

      {/* Follow System policy switch — cleanly separated from the language exhibition wall */}
      <SettingsGroupCard>
        <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="laptop" />
            <Text class="text-sm font-medium text-foreground truncate">
              {t("settings.language.system")}
            </Text>
            <ToneBadge label={systemResolvedLocaleMeta().nativeName} tone="neutral" />
          </View>
          <ToneSwitch
            checked={isSystemMode()}
            accessibilityLabel={t("settings.language.system")}
            testID="language-opt-system"
            onChange={(next) => {
              if (next) {
                setLocalePreference("system");
              } else {
                setLocalePreference(resolvedLocale());
              }
            }}
          />
        </View>
      </SettingsGroupCard>

      {/* Search bar for scaling smoothly to many languages */}
      <ToneInput
        value={query()}
        subtleFocus={true}
        prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
        placeholder={t("settings.language.searchPlaceholder")}
        accessibilityLabel={t("settings.language.searchPlaceholder")}
        testID="language-gallery-search"
        onChange={(v) => query.set(v)}
      />

      {/* Exhibition Wall Grid */}
      <View class="gap-2.5">
        <View class="flex-row items-center justify-between gap-2 px-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-xs font-medium text-ink-tertiary">
              {t("settings.language.availableSection")}
            </Text>
            <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {String(filteredLocales().length)}
              </Text>
            </View>
          </View>
        </View>

        <If
          when={filteredLocales().length > 0}
          else={
            <View
              style={G2}
              testID="language-gallery-empty"
              class="rounded-[12px] bg-surface px-4 py-8 items-center gap-3"
            >
              <Text class="text-sm text-ink-tertiary">
                {t("settings.language.emptySearch")}
              </Text>
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("settings.language.clearSearch")}
                testID="language-gallery-clear-search"
                onPress={() => query.set("")}
              />
            </View>
          }
        >
          <View
            testID="language-select"
            accessibilityLabel={t("settings.language.a11y")}
            class="gap-2.5"
          >
            <Each of={galleryRows()} key={(row) => row.key}>
              {(row) => (
                <View class="flex-row items-stretch gap-2.5">
                  <Each
                    of={row().slots.map((slot, idx) => ({
                      slot,
                      key: slot ? slot.id : `${row().key}-empty-${idx}`,
                    }))}
                    key={(cell) => cell.key}
                  >
                    {(cell) => (
                      <If
                        when={cell().slot !== null}
                        else={<View class="flex-1 min-w-0" />}
                      >
                        {cell().slot ? renderTile(cell().slot!) : <View class="flex-1 min-w-0" />}
                      </If>
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}
