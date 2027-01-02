/**
 * ModelCatalogSubpane — Dedicated secondary page displaying all active gateway models
 * with instant search, capability badges, provider attribution, and context window size.
 */
import { type JSX, signal, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import type { GatewayModelItem } from "../../lib/types";
import { ProviderBrandIcon, ToneBadge, ToneIcon, ToneInput } from "../../ui";
import { formatCompactTokenCount } from "./ai/aiSettingsHelpers";
import { SettingsGroupCard, SettingsSubpageHeader } from "./SettingsPrimitives";

export interface ModelCatalogSubpaneProps {
  gatewayModels: () => GatewayModelItem[];
  onBack: () => void;
}

export function ModelCatalogSubpane(props: ModelCatalogSubpaneProps): JSX.Element {
  const query = signal("");

  const filteredModels = (): GatewayModelItem[] => {
    const q = query().trim().toLowerCase();
    const all = props.gatewayModels();
    if (!q) return all;
    return all.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.display_name ?? "").toLowerCase().includes(q) ||
        (m.provider_name ?? "").toLowerCase().includes(q),
    );
  };

  return (
    <View testID="model-catalog-subpane" class="gap-4">
      <SettingsSubpageHeader
        backLabel={t("settings.models.backToModels")}
        title={t("settings.models.entry.catalog")}
        backTestID="model-catalog-back-btn"
        onBack={props.onBack}
        actions={
          <ToneBadge
            label={t("settings.models.summary.modelsCount", {
              count: String(props.gatewayModels().length),
            })}
            tone="neutral"
          />
        }
      />

      <If when={props.gatewayModels().length > 0}>
        <ToneInput
          value={query()}
          subtleFocus={true}
          prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
          placeholder={t("settings.models.catalog.searchPlaceholder")}
          accessibilityLabel={t("settings.models.catalog.searchPlaceholder")}
          testID="model-catalog-search"
          onChange={(v) => query.set(v)}
        />
      </If>

      <If
        when={filteredModels().length > 0}
        else={
          <SettingsGroupCard class="px-4 py-8 items-center">
            <Text class="text-sm text-ink-tertiary">
              {props.gatewayModels().length === 0
                ? t("settings.models.catalog.empty")
                : t("settings.models.catalog.emptySearch")}
            </Text>
          </SettingsGroupCard>
        }
      >
        <SettingsGroupCard testID="model-catalog-list">
          <Each of={filteredModels()} key={(m) => `${m.provider_id}:${m.id}`}>
            {(model, idx) => (
              <View
                testID={`catalog-model-row-${model().id}`}
                class={`min-h-[48px] px-4 py-2.5 flex-row items-center justify-between gap-3 ${
                  idx() > 0 ? "border-t border-border" : ""
                }`}
              >
                <View class="flex-1 min-w-0 flex-row items-center flex-wrap gap-2">
                  <ProviderBrandIcon
                    modelId={model().id}
                    preferModel={true}
                    name={model().provider_name}
                    kind={model().provider_kind}
                    size={18}
                    framed={false}
                  />
                  <Text class="text-base font-mono font-medium text-foreground truncate">
                    {model().display_name || model().id}
                  </Text>
                  <If when={model().is_default}>
                    <ToneBadge label={t("settings.ai.providers.defaultBadge")} tone="accent" />
                  </If>
                  <If when={model().capabilities.thinking}>
                    <ToneBadge label={t("settings.ai.catalog.capThinking")} tone="neutral" />
                  </If>
                  <If when={model().capabilities.vision}>
                    <ToneBadge label={t("settings.ai.catalog.capVision")} tone="neutral" />
                  </If>
                  <If when={model().capabilities.tool_use}>
                    <ToneBadge label={t("settings.ai.catalog.capTools")} tone="neutral" />
                  </If>
                </View>

                <View class="flex-row items-center gap-2.5 shrink-0">
                  <If when={Boolean(model().provider_name)}>
                    <Text class="text-sm text-ink-tertiary truncate max-w-[140px]">
                      {model().provider_name}
                    </Text>
                  </If>
                  <If when={model().context_window > 0}>
                    <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                      {formatCompactTokenCount(model().context_window)}
                    </Text>
                  </If>
                </View>
              </View>
            )}
          </Each>
        </SettingsGroupCard>
      </If>
    </View>
  );
}
