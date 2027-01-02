/**
 * StarterBundlesStrip — Restrained, collapsible 3-column strip of curated AI Starter Bundles.
 *
 * Visual discipline (Tone UI):
 * - Solid paper cards (`bg-surface border border-border`) with Apple G² continuous corners.
 * - Zero gradients, glow shadows, decorative icon frames, or marketing-banner chrome.
 * - Collapsed state reduces to a single quiet header row with zero visual distraction.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import {
  AI_STARTER_BUNDLES,
  type AiStarterBundle,
  pickPresetText,
} from "../../lib/pluginPresets";
import { G2, MOTION, ToneButton, ToneIcon } from "../../ui";

export interface StarterBundlesStripProps {
  items: StorePluginItem[];
  applyingBundleId: string | null;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onApplyBundle: (bundle: AiStarterBundle) => void;
}

interface BundleProgress {
  ready: number;
  total: number;
  allReady: boolean;
}

function computeBundleProgress(
  bundle: AiStarterBundle,
  items: StorePluginItem[],
): BundleProgress {
  let ready = 0;

  for (const coreId of bundle.corePlugins) {
    if (items.some((item) => item.id === coreId && item.enabled === true)) {
      ready += 1;
    }
  }

  for (const tplSlug of bundle.templateSlugs) {
    const templateId = `fdbase.template.${tplSlug}`;
    if (
      items.some(
        (item) =>
          (item.slug === tplSlug || item.id === templateId) &&
          (item.status === "installed" || item.enabled === true),
      )
    ) {
      ready += 1;
    }
  }

  const total = bundle.corePlugins.length + bundle.templateSlugs.length;
  return {
    ready,
    total,
    allReady: total > 0 && ready >= total,
  };
}

export function StarterBundlesStrip(props: StarterBundlesStripProps): JSX.Element {
  const toggleLabel = () =>
    props.collapsed
      ? t("settings.plugins.bundles.show")
      : t("settings.plugins.bundles.hide");

  return (
    <View testID="plugins-starter-bundles" class="gap-2.5">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-lg font-semibold text-foreground">
          {t("settings.plugins.bundles.title")}
        </Text>

        <Button
          testID="plugins-bundles-toggle"
          accessibilityLabel={toggleLabel()}
          style={MOTION.hover}
          onPress={() => props.onToggleCollapse()}
          class="min-h-7 px-2 py-0.5 rounded-sm bg-transparent hover:bg-tint-field active:bg-tint-strong flex-row items-center gap-1"
        >
          <Text class="text-sm font-medium text-ink-secondary">
            {toggleLabel()}
          </Text>
          <ToneIcon
            name={props.collapsed ? "chevron-down" : "chevron-up"}
            size={13}
            class="tint-ink-tertiary"
          />
        </Button>
      </View>

      <If when={!props.collapsed}>
        <View class="flex-row gap-3">
          <Each of={AI_STARTER_BUNDLES} key={(item) => item.id}>
            {(b) => {
              const progress = () => computeBundleProgress(b(), props.items);
              const isApplying = () => props.applyingBundleId === b().id;
              const isDisabled = () => progress().allReady || isApplying();
              const actionLabel = () => {
                if (progress().allReady) {
                  return t("settings.plugins.bundles.ready");
                }
                if (isApplying()) {
                  return t("settings.plugins.bundles.applying");
                }
                return t("settings.plugins.bundles.apply");
              };

              return (
                <View
                  testID={`starter-bundle-${b().id}`}
                  style={G2}
                  class="rounded-[14px] bg-surface border border-border p-3.5 gap-2.5 flex-1 min-w-0 justify-between"
                >
                  <View class="gap-1 min-w-0">
                    <Text
                      style={{ numberOfLines: 1 }}
                      class="text-base font-semibold text-foreground truncate"
                    >
                      {pickPresetText(b().title, resolvedLocale())}
                    </Text>
                    <Text
                      style={{ numberOfLines: 2 }}
                      class="text-sm text-ink-secondary leading-snug line-clamp-2"
                    >
                      {pickPresetText(b().summary, resolvedLocale())}
                    </Text>
                  </View>

                  <View class="flex-row items-center justify-between gap-2 pt-0.5">
                    <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                      {t("settings.plugins.bundles.progress", {
                        ready: progress().ready,
                        total: progress().total,
                      })}
                    </Text>

                    <ToneButton
                      testID={`starter-bundle-apply-${b().id}`}
                      variant="secondary"
                      size="sm"
                      disabled={isDisabled()}
                      busy={isApplying()}
                      label={actionLabel()}
                      class="shrink-0"
                      onPress={() => props.onApplyBundle(b())}
                    />
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
