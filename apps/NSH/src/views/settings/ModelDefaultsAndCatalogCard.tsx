/**
 * ModelDefaultsAndCatalogCard — Default chat model selector, default reasoning effort,
 * and progressive-disclosure model capability catalog for `ModelsSettingsPane` ("roles" tab).
 */
import { type JSX, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import {
  defaultReasoningEffort,
  preferredDefaultModelId,
  setDefaultReasoningEffort,
  setPreferredDefaultModelId,
} from "../../lib/aiSettingsPrefs";
import { t } from "../../lib/i18n";
import type { GatewayModelItem, ReasoningEffortLevel } from "../../lib/types";
import { ProviderBrandIcon, ToneBadge, ToneButton } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { formatCompactTokenCount } from "./ai/aiSettingsHelpers";
import {
  SettingsGroupCard,
  SettingsRow,
  SettingsRowIconBadge,
  SettingsSectionHeading,
} from "./SettingsPrimitives";
import { type SettingsOptionCardItem, SettingsOptionCards } from "./SettingsVisualCards";

export interface ModelDefaultsAndCatalogCardProps {
  gatewayModels: () => GatewayModelItem[];
}

export function ModelDefaultsAndCatalogCard(props: ModelDefaultsAndCatalogCardProps): JSX.Element {
  const catalogExpanded = signal(false);

  const effortItems = (): readonly SettingsOptionCardItem<ReasoningEffortLevel>[] => [
    { value: "off", title: t("settings.ai.defaults.effort.off"), icon: "minus", testID: "ai-default-reasoning-off" },
    { value: "low", title: t("settings.ai.defaults.effort.low"), icon: "zap", testID: "ai-default-reasoning-low" },
    { value: "medium", title: t("settings.ai.defaults.effort.medium"), icon: "sparkles", testID: "ai-default-reasoning-medium" },
    { value: "high", title: t("settings.ai.defaults.effort.high"), icon: "brain", testID: "ai-default-reasoning-high" },
    { value: "auto", title: t("settings.ai.defaults.effort.auto"), icon: "wand-2", testID: "ai-default-reasoning-auto" },
  ];

  const modelSelectItems = (): SelectItem[] => {
    const items: SelectItem[] = [{ value: "", title: t("settings.ai.defaults.followGateway") }];
    for (const model of props.gatewayModels()) {
      const label = model.display_name || model.id;
      items.push({
        value: model.id,
        title: model.provider_name ? `${label} · ${model.provider_name}` : label,
      });
    }
    return items;
  };

  const activeDefaultModel = (): GatewayModelItem | null => {
    const models = props.gatewayModels();
    if (models.length === 0) return null;
    const preferred = preferredDefaultModelId();
    if (preferred) {
      const matched = models.find((m) => m.id === preferred);
      if (matched) return matched;
    }
    return models.find((m) => m.is_default) ?? null;
  };

  return (
    <View class="gap-2">
      <SettingsSectionHeading title={t("settings.ai.defaults.section")} />
      <SettingsGroupCard>
        {/* Row 1: Default Model */}
        <View class="min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-1">
            <View class="flex-row items-center gap-2.5">
              <If
                when={activeDefaultModel() !== null}
                else={<SettingsRowIconBadge name="cpu" />}
              >
                <ProviderBrandIcon
                  modelId={activeDefaultModel()?.id}
                  preferModel={true}
                  name={activeDefaultModel()?.provider_name}
                  kind={activeDefaultModel()?.provider_kind}
                  size={28}
                />
              </If>
              <Text class="text-base font-medium text-foreground">
                {t("settings.ai.defaults.model")}
              </Text>
            </View>
            <If when={activeDefaultModel()}>
              {(model) => (
                <View class="flex-row items-center flex-wrap gap-1.5 pt-0.5">
                  <If when={model().capabilities.thinking}>
                    <ToneBadge label={t("settings.ai.catalog.capThinking")} tone="accent" />
                  </If>
                  <If when={model().capabilities.vision}>
                    <ToneBadge label={t("settings.ai.catalog.capVision")} tone="neutral" />
                  </If>
                  <If when={model().capabilities.tool_use}>
                    <ToneBadge label={t("settings.ai.catalog.capTools")} tone="neutral" />
                  </If>
                  <If when={model().context_window > 0}>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {formatCompactTokenCount(model().context_window)}
                    </Text>
                  </If>
                </View>
              )}
            </If>
          </View>

          <StyledSelect
            items={modelSelectItems()}
            value={preferredDefaultModelId() ?? ""}
            placeholder={t("settings.ai.defaults.followGateway")}
            accessibilityLabel={t("settings.ai.defaults.model")}
            testID="ai-default-model-select"
            class="w-[224px] shrink-0"
            onChange={(val) => setPreferredDefaultModelId(val || null)}
          />
        </View>

        {/* Row 2: Default Reasoning Effort */}
        <View class="border-t border-border">
          <SettingsRow icon="brain" title={t("settings.ai.defaults.reasoning")}>
            <SettingsOptionCards
              items={effortItems()}
              value={() => defaultReasoningEffort()}
              compact={true}
              accessibilityLabel={t("settings.ai.defaults.reasoning")}
              testID="ai-default-reasoning-segmented"
              onChange={(next) => setDefaultReasoningEffort(next)}
            />
          </SettingsRow>
        </View>

        {/* Row 3: Progressive Disclosure Model Catalog */}
        <If when={props.gatewayModels().length > 0}>
          <View class="px-4 py-2 border-t border-border flex-row items-center justify-between">
            <ToneButton
              variant="ghost"
              size="sm"
              label={
                catalogExpanded()
                  ? t("settings.ai.catalog.toggleHide")
                  : t("settings.ai.catalog.toggleShow", {
                      count: props.gatewayModels().length,
                    })
              }
              testID="ai-catalog-toggle"
              onPress={() => catalogExpanded.update((prev) => !prev)}
            />
          </View>

          <If when={catalogExpanded()}>
            <View>
              <Each of={props.gatewayModels()} key={(m) => `${m.provider_id}:${m.id}`}>
                {(model) => (
                  <View class="min-h-[42px] px-4 py-2 border-t border-border flex-row items-center justify-between gap-3">
                    <View class="flex-1 min-w-0 flex-row items-center flex-wrap gap-1.5">
                      <ProviderBrandIcon
                        modelId={model().id}
                        preferModel={true}
                        name={model().provider_name}
                        kind={model().provider_kind}
                        size={16}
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
                    <View class="flex-row items-center gap-2 shrink-0">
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
            </View>
          </If>
        </If>
      </SettingsGroupCard>
    </View>
  );
}
