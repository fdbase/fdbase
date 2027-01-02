/**
 * ProviderTemplatePickerView — ZCode / `dsh-provider-studio` visual provider template gallery.
 * Renders a searchable, grouped 2-column grid of curated AI provider cards with official brand
 * SVG logos (`ProviderBrandIcon`) and clean hostnames, plus a "Custom Provider" card.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import {
  G2,
  MOTION,
  ProviderBrandIcon,
  resolveMotionStyle,
  ToneIcon,
  ToneInput,
} from "../../ui";
import {
  CURATED_PROVIDER_TEMPLATES,
  hostOfUrl,
  type ProviderStudioCopyKey,
  type ProviderTemplate,
  type ProviderTemplateGroup,
  studioText,
  TEMPLATE_GROUP_ORDER,
  templateDisplayLabel,
} from "./providerTemplates";

export interface ProviderTemplatePickerViewProps {
  onPick: (template: ProviderTemplate | null) => void;
  onBack: () => void;
}

type PickerCardEntry =
  | { kind: "template"; id: string; template: ProviderTemplate }
  | { kind: "custom"; id: "__custom__" };

function chunkPairs<T>(items: readonly T[]): [T, T | null][] {
  const rows: [T, T | null][] = [];
  for (let i = 0; i < items.length; i += 2) {
    rows.push([items[i], items[i + 1] ?? null]);
  }
  return rows;
}

export function ProviderTemplatePickerView(
  props: ProviderTemplatePickerViewProps,
): JSX.Element {
  const query = signal("");
  const isZh = () => resolvedLocale().startsWith("zh");

  const filteredGroups = () => {
    const needle = query().trim().toLowerCase();
    const zh = isZh();
    const out: {
      group: ProviderTemplateGroup;
      title: string;
      count: number;
      rows: [PickerCardEntry, PickerCardEntry | null][];
    }[] = [];

    for (const group of TEMPLATE_GROUP_ORDER) {
      const matched = CURATED_PROVIDER_TEMPLATES.filter((tpl) => {
        if (tpl.group !== group) return false;
        if (!needle) return true;
        const haystack = [
          tpl.id,
          tpl.labelEn,
          tpl.labelZh ?? "",
          tpl.displayNameEn,
          tpl.displayNameZh ?? "",
          tpl.baseUrl,
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(needle);
      });

      const entries: PickerCardEntry[] = matched.map((tpl) => ({
        kind: "template",
        id: tpl.id,
        template: tpl,
      }));
      if (group === "common" && !needle) {
        entries.push({ kind: "custom", id: "__custom__" });
      }
      if (entries.length === 0) continue;

      out.push({
        group,
        title: studioText(`group.${group}` as ProviderStudioCopyKey),
        count: matched.length,
        rows: chunkPairs(entries),
      });
    }
    return out;
  };

  const renderCard = (entry: PickerCardEntry): JSX.Element => {
    if (entry.kind === "custom") {
      return (
        <Button
          testID="provider-preset-custom"
          accessibilityLabel={studioText("customProvider")}
          style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
          onPress={() => props.onPick(null)}
          class="flex-1 min-w-0 rounded-[12px] border border-dashed border-outline bg-surface/60 hover:bg-tint-field active:scale-[0.99] px-3.5 py-3 flex-row items-center gap-3"
        >
          <View
            style={G2}
            class="w-7 h-7 rounded-[8px] bg-tint-field items-center justify-center shrink-0"
          >
            <ToneIcon name="plus" size={15} class="tint-ink-secondary" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5 items-start">
            <Text class="text-base font-medium text-foreground truncate">
              {studioText("customProvider")}
            </Text>
            <Text class="text-sm text-ink-tertiary truncate">
              {studioText("customProviderHint")}
            </Text>
          </View>
          <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary shrink-0" />
        </Button>
      );
    }

    const tpl = entry.template;
    const label = templateDisplayLabel(tpl, isZh());
    const host = hostOfUrl(tpl.baseUrl);
    return (
      <Button
        testID={`provider-preset-${tpl.id}`}
        accessibilityLabel={label}
        style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
        onPress={() => props.onPick(tpl)}
        class="flex-1 min-w-0 rounded-[12px] bg-surface hover:bg-tint-field active:scale-[0.99] px-3.5 py-3 flex-row items-center gap-3"
      >
        <ProviderBrandIcon iconKey={tpl.icon} name={label} size={28} />
        <View class="flex-1 min-w-0 gap-0.5 items-start">
          <Text class="text-base font-medium text-foreground truncate">{label}</Text>
          <Text class="text-sm text-ink-tertiary truncate">{host || tpl.kind}</Text>
        </View>
        <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary shrink-0" />
      </Button>
    );
  };

  return (
    <View testID="provider-template-picker" class="gap-4">
      <View class="gap-1.5">
        <Button
          testID="provider-templates-back-btn"
          accessibilityLabel={studioText("backToList")}
          style={resolveMotionStyle(MOTION.hover)}
          onPress={props.onBack}
          class="self-start min-h-8 px-2 -ml-2 rounded-sm flex-row items-center gap-1.5 hover:bg-tint-field"
        >
          <ToneIcon name="arrow-left" size={14} class="tint-ink-secondary" />
          <Text class="text-base font-medium text-ink-secondary">
            {studioText("backToList")}
          </Text>
        </Button>
        <Text class="text-xl font-semibold text-foreground">
          {studioText("browseTemplates")}
        </Text>
      </View>

      <ToneInput
        value={query()}
        prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
        placeholder={studioText("searchTemplates")}
        testID="provider-template-search"
        onChange={(v) => query.set(v)}
      />

      <If
        when={filteredGroups().length > 0}
        else={
          <View style={G2} class="rounded-[12px] bg-surface px-4 py-6 items-center gap-2">
            <Text class="text-sm text-ink-tertiary">
              {studioText("noTemplateMatch")}
            </Text>
            <View class="w-[280px] pt-1">
              {renderCard({ kind: "custom", id: "__custom__" })}
            </View>
          </View>
        }
      >
        <View class="gap-5">
          <Each of={filteredGroups()} key={(g) => g.group}>
            {(group) => (
              <View class="gap-2">
                <View class="flex-row items-center gap-2 px-0.5">
                  <Text class="text-sm font-medium text-ink-secondary">{group().title}</Text>
                  <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {String(group().count)}
                    </Text>
                  </View>
                </View>

                <View class="gap-2">
                  <Each of={group().rows} key={(row) => row[0].id}>
                    {(pair) => (
                      <View class="flex-row gap-2.5">
                        {renderCard(pair()[0])}
                        <If
                          when={pair()[1] !== null}
                          else={<View class="flex-1 min-w-0" />}
                        >
                          {pair()[1] ? renderCard(pair()[1]!) : <View class="flex-1 min-w-0" />}
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
