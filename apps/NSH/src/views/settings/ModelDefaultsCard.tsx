/**
 * ModelDefaultsCard — Minimal Level-1 default chat preferences card:
 * 1. Default model selector
 * 2. Default reasoning effort selector
 * Zero capability-tag clutter; full model catalog lives in `ModelCatalogSubpane`.
 */
import { type JSX, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import {
  defaultReasoningEffort,
  preferredDefaultModelId,
  setDefaultReasoningEffort,
  setPreferredDefaultModelId,
} from "../../lib/aiSettingsPrefs";
import { t } from "../../lib/i18n";
import type { GatewayModelItem, ReasoningEffortLevel } from "../../lib/types";
import { ProviderBrandIcon } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  SettingsGroupCard,
  SettingsRow,
  SettingsRowIconBadge,
  SettingsSectionHeading,
} from "./SettingsPrimitives";
import { type SettingsOptionCardItem, SettingsOptionCards } from "./SettingsVisualCards";

export interface ModelDefaultsCardProps {
  gatewayModels: () => GatewayModelItem[];
}

export function ModelDefaultsCard(props: ModelDefaultsCardProps): JSX.Element {
  const effortItems = (): readonly SettingsOptionCardItem<ReasoningEffortLevel>[] => [
    {
      value: "off",
      title: t("settings.ai.defaults.effort.off"),
      icon: "minus",
      testID: "ai-default-reasoning-off",
    },
    {
      value: "low",
      title: t("settings.ai.defaults.effort.low"),
      icon: "zap",
      testID: "ai-default-reasoning-low",
    },
    {
      value: "medium",
      title: t("settings.ai.defaults.effort.medium"),
      icon: "sparkles",
      testID: "ai-default-reasoning-medium",
    },
    {
      value: "high",
      title: t("settings.ai.defaults.effort.high"),
      icon: "brain",
      testID: "ai-default-reasoning-high",
    },
    {
      value: "auto",
      title: t("settings.ai.defaults.effort.auto"),
      icon: "wand-2",
      testID: "ai-default-reasoning-auto",
    },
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
    <View testID="model-defaults-card" class="gap-2">
      <SettingsSectionHeading title={t("settings.models.section.defaults")} />
      <SettingsGroupCard>
        <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <If when={activeDefaultModel() !== null} else={<SettingsRowIconBadge name="cpu" />}>
              <ProviderBrandIcon
                modelId={activeDefaultModel()?.id}
                preferModel={true}
                name={activeDefaultModel()?.provider_name}
                kind={activeDefaultModel()?.provider_kind}
                size={28}
              />
            </If>
            <Text class="text-base font-medium text-foreground truncate">
              {t("settings.ai.defaults.model")}
            </Text>
          </View>

          <StyledSelect
            items={modelSelectItems()}
            value={preferredDefaultModelId() ?? ""}
            placeholder={t("settings.ai.defaults.followGateway")}
            accessibilityLabel={t("settings.ai.defaults.model")}
            testID="ai-default-model-select"
            class="w-[240px] shrink-0"
            onChange={(val) => setPreferredDefaultModelId(val || null)}
          />
        </View>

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
      </SettingsGroupCard>
    </View>
  );
}
