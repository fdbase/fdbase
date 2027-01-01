/**
 * AiSettingsPane — Unified Desktop AI & Models settings hub:
 * - Single primary CTA ("Add Provider") + ghost refresh button
 * - Compact 4-metric overview strip (zero dashboard noise)
 * - Segmented tabs: Providers & Models / Local Engines / Usage Ledger
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import {
  hydrateAiSettingsPrefs,
  preferredDefaultModelId,
} from "../../lib/aiSettingsPrefs";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { currentUser } from "../../lib/store";
import type {
  FallbackProfile,
  GatewayModelItem,
  HarnessAgentInfo,
  LocalIntelligenceDiscoveryResult,
  ProviderSummary,
  UsageLimitSnapshot,
} from "../../lib/types";
import {
  G2,
  ToneButton,
  ToneIcon,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { LocalEnginesTabSection } from "./ai/LocalEnginesTabSection";
import { ProviderEditorDialog } from "./ai/ProviderEditorDialog";
import { ProvidersTabSection } from "./ai/ProvidersTabSection";
import { UsageLedgerTabSection } from "./ai/UsageLedgerTabSection";

type AiSettingsTab = "providers" | "engines" | "usage";

function isLocalServerOnline(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "online" || normalized === "running" || normalized === "healthy";
}

export function AiSettingsPane(): JSX.Element {
  const activeTab = signal<AiSettingsTab>("providers");
  const providers = signal<ProviderSummary[]>([]);
  const gatewayModels = signal<GatewayModelItem[]>([]);
  const harnesses = signal<HarnessAgentInfo[]>([]);
  const fallbackProfiles = signal<FallbackProfile[]>([]);
  const usageLimits = signal<UsageLimitSnapshot[]>([]);
  const discovery = signal<LocalIntelligenceDiscoveryResult | null>(null);
  const loading = signal(false);
  const scanningDiscovery = signal(false);

  const editorOpen = signal(false);
  const editingProvider = signal<ProviderSummary | null>(null);

  const isAdmin = (): boolean => {
    const role = (currentUser().role ?? "").trim().toLowerCase();
    return role !== "member" && role !== "viewer";
  };

  const tabItems = (): ToneSegmentedItem<AiSettingsTab>[] => [
    {
      value: "providers",
      label: t("settings.ai.tab.providers"),
      testID: "ai-tab-providers",
    },
    {
      value: "engines",
      label: t("settings.ai.tab.engines"),
      testID: "ai-tab-engines",
    },
    {
      value: "usage",
      label: t("settings.ai.tab.usage"),
      testID: "ai-tab-usage",
    },
  ];

  const loadAll = async (forceDiscovery = false) => {
    loading.set(true);
    try {
      const [, providerList, modelsRes, harnessList, fallbackList, limitsList, discRes] =
        await Promise.all([
          hydrateAiSettingsPrefs().catch(() => undefined),
          apiClient.listProviders().catch(() => [] as ProviderSummary[]),
          apiClient
            .listGatewayModels()
            .catch(() => ({ models: [] as GatewayModelItem[] })),
          nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
          nativeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]),
          nativeBridge.usageLimits().catch(() => [] as UsageLimitSnapshot[]),
          nativeBridge
            .nodeDiscover(forceDiscovery)
            .catch(() => null as LocalIntelligenceDiscoveryResult | null),
        ]);

      providers.set(Array.isArray(providerList) ? providerList : []);
      gatewayModels.set(Array.isArray(modelsRes?.models) ? modelsRes.models : []);
      harnesses.set(Array.isArray(harnessList) ? harnessList : []);
      fallbackProfiles.set(Array.isArray(fallbackList) ? fallbackList : []);
      usageLimits.set(Array.isArray(limitsList) ? limitsList : []);
      if (discRes) discovery.set(discRes);
    } finally {
      loading.set(false);
    }
  };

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

  let initialized = false;
  effect(() => {
    if (initialized) return;
    initialized = true;
    void loadAll(false);
  });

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

  const enabledProvidersCount = (): number =>
    providers().filter((p) => p.enabled).length;

  const availableModelsCount = (): number => gatewayModels().length;

  const localEnginesCount = (): number => {
    const availableCliIds = new Set<string>();
    for (const h of harnesses()) {
      if (h.available) availableCliIds.add(h.id.toLowerCase());
    }
    for (const c of discovery()?.cli_agents ?? []) {
      if (c.available) availableCliIds.add(c.id.toLowerCase());
    }
    const onlineLocalModels = (discovery()?.local_models ?? []).filter((s) =>
      isLocalServerOnline(s.status),
    ).length;
    // +1 for built-in ZeroClaw engine
    return onlineLocalModels + availableCliIds.size + 1;
  };

  return (
    <View testID="ai-settings-pane" class="gap-5">
      {/* Header Row */}
      <View class="flex-row items-center justify-between gap-4">
        <Text class="text-2xl font-semibold text-foreground">
          {t("settings.ai.title")}
        </Text>
        <View class="flex-row items-center gap-2 shrink-0">
          <ToneButton
            variant="ghost"
            size="icon"
            accessibilityLabel={t("settings.ai.refresh")}
            tooltip={t("settings.ai.refresh")}
            busy={loading()}
            testID="ai-refresh-btn"
            onPress={() => void loadAll(true)}
          >
            <ToneIcon name="refresh-cw" size={14} />
          </ToneButton>
          <If when={isAdmin()}>
            <ToneButton
              variant="primary"
              size="md"
              label={t("settings.ai.addProvider")}
              testID="ai-add-provider-btn"
              onPress={() => {
                editingProvider.set(null);
                editorOpen.set(true);
              }}
            />
          </If>
        </View>
      </View>

      {/* Compact Overview Strip */}
      <View
        style={G2}
        testID="ai-overview-strip"
        class="rounded-[12px] bg-tint-group border border-border px-4 py-3 flex-row items-center justify-between gap-4"
      >
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-xs text-ink-tertiary">
            {t("settings.ai.overview.defaultModel")}
          </Text>
          <Text
            testID="ai-overview-default-model"
            class="text-sm font-medium text-foreground truncate tabular-nums"
          >
            {currentDefaultModelLabel()}
          </Text>
        </View>

        <View class="gap-0.5 shrink-0">
          <Text class="text-xs text-ink-tertiary">
            {t("settings.ai.overview.providers")}
          </Text>
          <Text
            testID="ai-overview-providers-count"
            class="text-sm font-semibold text-foreground tabular-nums"
          >
            {String(enabledProvidersCount())}
          </Text>
        </View>

        <View class="gap-0.5 shrink-0">
          <Text class="text-xs text-ink-tertiary">
            {t("settings.ai.overview.models")}
          </Text>
          <Text
            testID="ai-overview-models-count"
            class="text-sm font-semibold text-foreground tabular-nums"
          >
            {String(availableModelsCount())}
          </Text>
        </View>

        <View class="gap-0.5 shrink-0">
          <Text class="text-xs text-ink-tertiary">
            {t("settings.ai.overview.localEngines")}
          </Text>
          <Text
            testID="ai-overview-engines-count"
            class="text-sm font-semibold text-foreground tabular-nums"
          >
            {String(localEnginesCount())}
          </Text>
        </View>
      </View>

      {/* Segmented Tab Bar */}
      <ToneSegmented
        items={tabItems()}
        value={() => activeTab()}
        accessibilityLabel={t("settings.ai.title")}
        testID="ai-settings-tabs"
        onChange={(next) => {
          animateAgentLayout(160);
          activeTab.set(next);
        }}
      />

      {/* Tab Content */}
      <If when={activeTab() === "providers"}>
        <ProvidersTabSection
          providers={() => providers()}
          gatewayModels={() => gatewayModels()}
          discovery={() => discovery()}
          loading={() => loading()}
          scanningDiscovery={() => scanningDiscovery()}
          isAdmin={() => isAdmin()}
          onAddProvider={() => {
            editingProvider.set(null);
            editorOpen.set(true);
          }}
          onEditProvider={(p) => {
            editingProvider.set(p);
            editorOpen.set(true);
          }}
          onRescanDiscovery={() => void handleRescanDiscovery()}
          onMutated={() => loadAll(false)}
        />
      </If>

      <If when={activeTab() === "engines"}>
        <LocalEnginesTabSection
          harnesses={() => harnesses()}
          discovery={() => discovery()}
          fallbackProfiles={() => fallbackProfiles()}
          onRefresh={() => loadAll(false)}
        />
      </If>

      <If when={activeTab() === "usage"}>
        <UsageLedgerTabSection usageLimits={() => usageLimits()} />
      </If>

      {/* Provider Editor Modal */}
      <ProviderEditorDialog
        open={editorOpen()}
        editingProvider={editingProvider()}
        onClose={() => {
          editorOpen.set(false);
          editingProvider.set(null);
        }}
        onSaved={() => {
          void loadAll(false);
        }}
      />
    </View>
  );
}
