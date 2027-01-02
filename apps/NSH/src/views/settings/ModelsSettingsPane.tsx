/**
 * ModelsSettingsPane — Unified "Models & Providers" (`models`) hub consolidating the former
 * `ProvidersSettingsPane`, `AiSettingsPane`, and `FallbackChainSubpane` into 4 clean tabs:
 *   1. Providers & Keys (`providers`) — full Vault-safe CRUD, probes, clone, overrides, templates
 *   2. Model Roles (`roles`) — default model, reasoning effort, catalog, PG17 role assignments
 *   3. Fallback Chain (`fallback`) — Edge failover priority ordering & cooldown health reset
 *   4. Local Discovery (`discovery`) — Ollama / LM Studio auto-discovery & one-click import
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { hydrateAiSettingsPrefs, preferredDefaultModelId } from "../../lib/aiSettingsPrefs";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServerId } from "../../lib/store";
import type {
  GatewayModelItem,
  LocalIntelligenceDiscoveryResult,
  ModelRoleAssignments,
  ProviderSummary,
} from "../../lib/types";
import { ProviderBrandIcon, ToneButton, ToneIcon, ToneSegmented, type ToneSegmentedItem } from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { FallbackChainSubpane } from "./FallbackChainSubpane";
import { LocalDiscoverySubpane } from "./LocalDiscoverySubpane";
import { ModelDefaultsAndCatalogCard } from "./ModelDefaultsAndCatalogCard";
import { type ProvidersPaneActions, ProvidersSettingsPane } from "./ProvidersSettingsPane";
import { ModelRolesCard } from "./ProviderUsageSubpane";
import { SettingsGroupCard, SettingsPageHeader } from "./SettingsPrimitives";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export type ModelsTabKey = "providers" | "roles" | "fallback" | "discovery";

export interface ModelsSettingsPaneProps {
  readOnly?: boolean;
}

function isLocalServerOnline(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "online" || normalized === "running" || normalized === "healthy";
}

export function ModelsSettingsPane(props?: ModelsSettingsPaneProps): JSX.Element {
  const activeTab = signal<ModelsTabKey>("providers");
  const providers = signal<ProviderSummary[]>([]);
  const gatewayModels = signal<GatewayModelItem[]>([]);
  const roleAssignments = signal<ModelRoleAssignments>({});
  const discovery = signal<LocalIntelligenceDiscoveryResult | null>(null);
  const loading = signal(false);
  const scanningDiscovery = signal(false);
  const inProviderSubView = signal(false);
  let providersActions: ProvidersPaneActions | null = null;
  let pendingOpenAdd = false;

  const isReadOnly = () => Boolean(props?.readOnly);

  const tabItems = (): readonly ToneSegmentedItem<ModelsTabKey>[] => [
    {
      value: "providers",
      label: t("settings.models.tab.providers"),
      testID: "models-tab-providers",
    },
    {
      value: "roles",
      label: t("settings.models.tab.roles"),
      testID: "models-tab-roles",
    },
    {
      value: "fallback",
      label: t("settings.models.tab.fallback"),
      testID: "models-tab-fallback",
    },
    {
      value: "discovery",
      label: t("settings.models.tab.discovery"),
      testID: "models-tab-discovery",
    },
  ];

  const loadMeta = async (forceDiscovery = false) => {
    loading.set(true);
    try {
      const [, providerList, modelsRes, sysSettings, discRes] = await Promise.all([
        hydrateAiSettingsPrefs().catch(() => undefined),
        apiClient.listProviders().catch(() => [] as ProviderSummary[]),
        apiClient
          .listGatewayModels()
          .catch(() => ({ models: [] as GatewayModelItem[] })),
        apiClient.getSystemSettings().catch(() => null),
        nativeBridge
          .nodeDiscover(forceDiscovery)
          .catch(() => null as LocalIntelligenceDiscoveryResult | null),
      ]);
      providers.set(Array.isArray(providerList) ? providerList : []);
      gatewayModels.set(Array.isArray(modelsRes?.models) ? modelsRes.models : []);
      if (sysSettings) roleAssignments.set({ ...(sysSettings.model_roles ?? {}) });
      if (discRes) discovery.set(discRes);
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    void activeServerId();
    void loadMeta(false);
  });

  // Auto-select matching sub-tab when jumping from Settings search highlight anchors
  effect(() => {
    const anchor = settingsHighlightAnchor();
    if (!anchor) return;
    queueMicrotask(() => {
      if (anchor === "model-roles") activeTab.set("roles");
      else if (anchor === "fallback-chain") activeTab.set("fallback");
      else if (anchor === "local-discovery") activeTab.set("discovery");
      else if (anchor === "providers-list" || anchor === "providers-import") {
        activeTab.set("providers");
      }
    });
  });

  const handleRescanDiscovery = async () => {
    if (scanningDiscovery()) return;
    scanningDiscovery.set(true);
    try {
      const res = await nativeBridge.nodeDiscover(true).catch(() => null);
      if (res) discovery.set(res);
    } finally {
      scanningDiscovery.set(false);
    }
  };

  const currentDefaultModelLabel = (): string => {
    const preferred = preferredDefaultModelId();
    if (preferred) {
      const matched = gatewayModels().find((m) => m.id === preferred);
      return matched?.display_name || matched?.id || preferred;
    }
    const gwDefault = gatewayModels().find((m) => m.is_default);
    if (gwDefault) return gwDefault.display_name || gwDefault.id;
    const providerDefault = providers().find((p) => p.is_default)?.default_model;
    if (providerDefault) return providerDefault;
    return t("settings.ai.overview.notConfigured");
  };

  const enabledProvidersCount = () => providers().filter((p) => p.enabled).length;
  const availableModelsCount = () => gatewayModels().length;
  const onlineLocalServersCount = () =>
    (discovery()?.local_models ?? []).filter((s) => isLocalServerOnline(s.status)).length;

  const currentDefaultModelId = (): string | null => {
    const preferred = preferredDefaultModelId();
    if (preferred) return preferred;
    const gwDefault = gatewayModels().find((m) => m.is_default);
    if (gwDefault) return gwDefault.id;
    return providers().find((p) => p.is_default)?.default_model ?? null;
  };

  const currentDefaultProvider = (): ProviderSummary | null =>
    providers().find((p) => p.is_default) ?? providers()[0] ?? null;

  const showTopChrome = () => !(activeTab() === "providers" && inProviderSubView());

  return (
    <View testID="models-settings-pane" class="gap-5">
      <If when={showTopChrome()}>
        <SettingsPageHeader
          title={t("settings.nav.models")}
          actions={
            <>
              <ToneButton
                variant="ghost"
                size="icon"
                accessibilityLabel={t("settings.ai.refresh")}
                tooltip={t("settings.ai.refresh")}
                busy={loading()}
                testID="models-refresh-btn"
                onPress={() => {
                  providersActions?.reload();
                  void loadMeta(true);
                }}
              >
                <ToneIcon name="refresh-cw" size={14} />
              </ToneButton>
              <If when={!isReadOnly()}>
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={t("settings.providers.add")}
                  testID="models-add-provider-btn"
                  onPress={() => {
                    if (activeTab() === "providers" && providersActions) {
                      providersActions.openAdd();
                    } else {
                      pendingOpenAdd = true;
                      activeTab.set("providers");
                    }
                  }}
                />
              </If>
            </>
          }
        />

        {/* Compact Overview Strip */}
        <SettingsGroupCard testID="models-overview-strip" class="px-4 py-3 flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <ProviderBrandIcon
              modelId={currentDefaultModelId()}
              preferModel={true}
              name={currentDefaultProvider()?.name}
              baseUrl={currentDefaultProvider()?.base_url}
              kind={currentDefaultProvider()?.kind}
              size={28}
            />
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-sm text-ink-tertiary">{t("settings.ai.overview.defaultModel")}</Text>
              <Text
                testID="models-overview-default-model"
                class="text-base font-medium text-foreground truncate tabular-nums"
              >
                {currentDefaultModelLabel()}
              </Text>
            </View>
          </View>
          <View class="gap-0.5 shrink-0">
            <Text class="text-sm text-ink-tertiary">{t("settings.ai.overview.providers")}</Text>
            <Text
              testID="models-overview-providers-count"
              class="text-base font-semibold text-foreground tabular-nums"
            >
              {String(enabledProvidersCount())}
            </Text>
          </View>
          <View class="gap-0.5 shrink-0">
            <Text class="text-sm text-ink-tertiary">{t("settings.ai.overview.models")}</Text>
            <Text
              testID="models-overview-models-count"
              class="text-base font-semibold text-foreground tabular-nums"
            >
              {String(availableModelsCount())}
            </Text>
          </View>
          <View class="gap-0.5 shrink-0">
            <Text class="text-sm text-ink-tertiary">{t("settings.models.tab.discovery")}</Text>
            <Text
              testID="models-overview-discovery-count"
              class="text-base font-semibold text-foreground tabular-nums"
            >
              {String(onlineLocalServersCount())}
            </Text>
          </View>
        </SettingsGroupCard>

        {/* Segmented Tabs */}
        <ToneSegmented
          items={tabItems()}
          value={() => activeTab()}
          accessibilityLabel={t("settings.nav.models")}
          testID="models-settings-tabs"
          onChange={(next) => {
            animateAgentLayout(160);
            activeTab.set(next);
          }}
        />
      </If>

      {/* Tab 1: Providers & Keys */}
      <If when={activeTab() === "providers"}>
        <ProvidersSettingsPane
          embedded={true}
          hideModelRoles={true}
          readOnly={isReadOnly()}
          onSubViewChange={(inSub) => inProviderSubView.set(inSub)}
          onRegisterActions={(actions) => {
            providersActions = actions;
            if (actions && pendingOpenAdd) {
              pendingOpenAdd = false;
              actions.openAdd();
            }
          }}
          onProvidersChanged={(list) => {
            providers.set(list);
            void loadMeta(false);
          }}
        />
      </If>

      {/* Tab 2: Model Roles & Default Chat Preferences */}
      <If when={activeTab() === "roles"}>
        <View testID="models-roles-tab-panel" class="gap-5">
          <ModelDefaultsAndCatalogCard gatewayModels={() => gatewayModels()} />
          <ModelRolesCard
            providers={providers()}
            assignments={roleAssignments()}
            readOnly={isReadOnly()}
            onChange={(next) => roleAssignments.set(next)}
          />
        </View>
      </If>

      {/* Tab 3: Fallback Chain */}
      <If when={activeTab() === "fallback"}>
        <FallbackChainSubpane readOnly={false} />
      </If>

      {/* Tab 4: Local Model Discovery */}
      <If when={activeTab() === "discovery"}>
        <LocalDiscoverySubpane
          providers={() => providers()}
          discovery={() => discovery()}
          scanning={() => scanningDiscovery()}
          readOnly={isReadOnly()}
          onRescan={() => void handleRescanDiscovery()}
          onMutated={async () => {
            providersActions?.reload();
            await loadMeta(false);
          }}
        />
      </If>
    </View>
  );
}
