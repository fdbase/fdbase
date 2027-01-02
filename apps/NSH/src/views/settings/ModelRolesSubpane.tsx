/**
 * ModelRolesSubpane — Dedicated secondary page for role-based model routing
 * (`default` / `title` / `compact` / `subagent`) via `/api/v1/settings`.
 */
import { type JSX, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { type MessageKey, t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { ModelRoleAssignments, ModelRoleKind, ProviderSummary } from "../../lib/types";
import { ToneButton } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { SettingsGroupCard, SettingsSubpageHeader } from "./SettingsPrimitives";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

const MODEL_ROLE_KEYS: readonly ModelRoleKind[] = ["default", "title", "compact", "subagent"];
const ROLE_EFFORT_OPTIONS = ["", "off", "low", "medium", "high", "auto"] as const;

export interface ModelRolesSubpaneProps {
  providers: () => ProviderSummary[];
  assignments: () => ModelRoleAssignments;
  readOnly?: boolean;
  onChange: (next: ModelRoleAssignments) => void;
  onBack: () => void;
}

export function ModelRolesSubpane(props: ModelRolesSubpaneProps): JSX.Element {
  const saving = signal(false);

  const enabledProviderItems = (): SelectItem[] => [
    { value: "", title: t("settings.modelRoles.followDefault") },
    ...props
      .providers()
      .filter((p) => p.enabled)
      .map((p) => ({ value: p.id, title: p.name })),
  ];

  const modelsForProvider = (providerId?: string | null): SelectItem[] => {
    const prov = props.providers().find((p) => p.id === providerId);
    const list = prov
      ? Array.from(new Set([prov.default_model, ...(prov.models ?? [])].filter(Boolean)))
      : [];
    return [
      { value: "", title: t("settings.modelRoles.followDefault") },
      ...list.map((m) => ({ value: m, title: m })),
    ];
  };

  const effortItems = (): SelectItem[] =>
    ROLE_EFFORT_OPTIONS.map((lvl) => ({
      value: lvl,
      title: lvl
        ? t(`agent.effort.${lvl}` as MessageKey)
        : t("settings.modelRoles.followDefault"),
    }));

  const handleSave = async () => {
    if (props.readOnly) return;
    saving.set(true);
    try {
      const updated = await apiClient.updateSystemSettings({
        model_roles: props.assignments(),
      });
      const next = { ...(updated.model_roles ?? {}) };
      props.onChange(next);
      pushToast({ title: t("settings.modelRoles.savedToast"), severity: "success" });
    } catch (err) {
      pushToast({
        title: t("settings.modelRoles.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      saving.set(false);
    }
  };

  return (
    <View testID="model-roles-subpane" class="gap-4">
      <SettingsSubpageHeader
        backLabel={t("settings.models.backToModels")}
        title={t("settings.models.entry.roles")}
        backTestID="model-roles-back-btn"
        onBack={props.onBack}
        actions={
          <If when={!props.readOnly}>
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.modelRoles.save")}
              busy={saving()}
              testID="model-roles-save-btn"
              onPress={() => void handleSave()}
            />
          </If>
        }
      />

      <SettingsGroupCard
        testID="model-roles-card"
        highlighted={settingsHighlightAnchor() === "model-roles"}
      >
        <View
          testID="model-roles-col-headers"
          class="px-4 py-2 border-b border-border bg-tint-group/40 flex-row items-center gap-2"
        >
          <Text class="flex-1 min-w-[160px] text-sm font-medium text-ink-tertiary">
            {t("settings.modelRoles.colProvider")}
          </Text>
          <Text class="flex-1 min-w-[160px] text-sm font-medium text-ink-tertiary">
            {t("settings.modelRoles.colModel")}
          </Text>
          <Text class="w-[128px] text-sm font-medium text-ink-tertiary">
            {t("settings.modelRoles.colEffort")}
          </Text>
        </View>

        <Each of={[...MODEL_ROLE_KEYS]} key={(r) => r}>
          {(role, idx) => {
            const target = () => props.assignments()[role()] ?? {};
            return (
              <View
                class={`px-4 py-3 gap-2 ${
                  idx() < MODEL_ROLE_KEYS.length - 1 ? "border-b border-border" : ""
                }`}
              >
                <Text class="text-base font-medium text-foreground">
                  {t(`settings.modelRoles.role.${role()}` as MessageKey)}
                </Text>
                <View class="flex-row gap-2 flex-wrap">
                  <StyledSelect
                    items={enabledProviderItems()}
                    value={target().provider_id ?? ""}
                    placeholder={t("settings.modelRoles.providerPlaceholder")}
                    class="flex-1 min-w-[160px]"
                    testID={`model-role-provider-${role()}`}
                    onChange={(val) => {
                      if (props.readOnly) return;
                      const cur = props.assignments();
                      const prov = props.providers().find((p) => p.id === val);
                      props.onChange({
                        ...cur,
                        [role()]: val
                          ? {
                              provider_id: val,
                              model: prov?.default_model ?? null,
                              reasoning_effort: cur[role()]?.reasoning_effort ?? null,
                            }
                          : null,
                      });
                    }}
                  />
                  <StyledSelect
                    items={modelsForProvider(target().provider_id)}
                    value={target().model ?? ""}
                    placeholder={t("settings.modelRoles.modelPlaceholder")}
                    class="flex-1 min-w-[160px]"
                    testID={`model-role-model-${role()}`}
                    onChange={(val) => {
                      if (props.readOnly) return;
                      const cur = props.assignments();
                      props.onChange({
                        ...cur,
                        [role()]: { ...(cur[role()] ?? {}), model: val || null },
                      });
                    }}
                  />
                  <StyledSelect
                    items={effortItems()}
                    value={target().reasoning_effort ?? ""}
                    placeholder={t("settings.modelRoles.effortPlaceholder")}
                    class="w-[128px]"
                    testID={`model-role-effort-${role()}`}
                    onChange={(val) => {
                      if (props.readOnly) return;
                      const cur = props.assignments();
                      props.onChange({
                        ...cur,
                        [role()]: {
                          ...(cur[role()] ?? {}),
                          reasoning_effort: val || null,
                        },
                      });
                    }}
                  />
                </View>
              </View>
            );
          }}
        </Each>
      </SettingsGroupCard>
    </View>
  );
}
