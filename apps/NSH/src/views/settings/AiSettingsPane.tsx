/**
 * AiSettingsPane — Unified Desktop AI & Models settings hub (ZC-10/20/22/28/30):
 * - InstanceScopeHeader with activeServerId() change guard (discards unsaved drafts & reloads)
 * - Single primary CTA ("Add Provider") + ghost refresh button
 * - Compact 4-metric overview strip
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
import { activeServerId } from "../../lib/store";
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
import { ModelOverrideDialog } from "./ai/ModelOverrideDialog";
import { ProviderEditorDialog } from "./ai/ProviderEditorDialog";
import { ProvidersTabSection } from "./ai/ProvidersTabSection";
import { ProviderUsageSubpane } from "./ai/ProviderUsageSubpane";
import { TemplateTransferDialog } from "./ai/TemplateTransferDialog";
import {
  InstanceScopeHeader,
  isCurrentUserOrgAdmin,
} from "./InstanceScopeHeader";
import {
  type ModelRolesConfig,
  type ProviderSummaryExtended,
  settingsApiCompat,
} from "./settingsApiCompat";
import { highlightedSettingAnchor } from "./settingsSearchIndex";

export interface AiSettingsPaneProps {
  onOpenLocalHarness?: () => void;
}

type AiSettingsTab = "providers" | "engines" | "usage";

function isLocalServerOnline(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "online" || normalized === "running" || normalized === "healthy";
}

export function AiSettingsPane(props: AiSettingsPaneProps): JSX.Element {
  const activeTab = signal<AiSettingsTab>("providers");
  const providers = signal<ProviderSummary[]>([]);
  const gatewayModels = signal<GatewayModelItem[]>([]);
  const harnesses = signal<HarnessAgentInfo[]>([]);
  const fallbackProfiles = signal<FallbackProfile[]>([]);
  const usageLimits = signal<UsageLimitSnapshot[]>([]);
  const discovery = signal<LocalIntelligenceDiscoveryResult | null>(null);
  const modelRoles = signal<ModelRolesConfig>({
    default_chat: "",
    fast_auxiliary: "",
    compaction: "",
    subagent: "",
  });
  const loading = signal(false);
  const scanningDiscovery = signal(false);

  const editorOpen = signal(false);
  const editingProvider = signal<ProviderSummary | null>(null);
  const overrideProvider = signal<ProviderSummaryExtended | null>(null);
  const templateDialogOpen = signal(false);
  const templateInitialMode = signal<"export" | "import" | "cross_instance">("export");

  const isAdmin = (): boolean => isCurrentUserOrgAdmin();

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

  let loadSeq = 0;

  const loadAll = async (forceDiscovery = false) => {
    const seq = ++loadSeq;
    loading.set(true);
    try {
      const [
        ,
        providerList,
        modelsRes,
        harnessList,
        fallbackList,
        limitsList,
        discRes,
        rolesRes,
      ] = await Promise.all([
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
        settingsApiCompat.getModelRoles().catch(() => modelRoles()),
      ]);
      if (seq !== loadSeq) return;

      providers.set(Array.isArray(providerList) ? providerList : []);
      gatewayModels.set(Array.isArray(modelsRes?.models) ? modelsRes.models : []);
      harnesses.set(Array.isArray(harnessList) ? harnessList : []);
      fallbackProfiles.set(Array.isArray(fallbackList) ? fallbackList : []);
      usageLimits.set(Array.isArray(limitsList) ? limitsList : []);
      if (discRes) discovery.set(discRes);
      modelRoles.set(rolesRes);
    } finally {
      if (seq === loadSeq) {
        loading.set(false);
      }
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

  // ZC-30: React to activeServerId() switches — immediately discard unsaved modal drafts & reload
  let lastServerId: string | null = null;
  effect(() => {
    const currentSrvId = activeServerId();
    if (lastServerId !== null && lastServerId !== currentSrvId) {
      editorOpen.set(false);
      editingProvider.set(null);
      overrideProvider.set(null);
      templateDialogOpen.set(false);
    }
    lastServerId = currentSrvId;
    queueMicrotask(() => {
      void loadAll(false);
    });
  });

  // Auto-switch tab when fuzzy search targets fallback or usage subpane
  effect(() => {
    const anchor = highlightedSettingAnchor();
    if (anchor === "ai-fallback-subpane") {
      activeTab.set("engines");
    } else if (anchor === "ai-usage-subpane") {
      activeTab.set("usage");
    }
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
    return onlineLocalModels + availableCliIds.size + 1;
  };

  return (
    <View
      testID="ai-settings-pane"
      class={`gap-5 rounded-[14px] ${
        highlightedSettingAnchor() === "ai-settings-pane"
          ? "ring-2 ring-primary p-1"
          : ""
      }`}
    >
      {/* ZC-30: Instance Scope Header */}
      <InstanceScopeHeader onOpenLocalHarness={props.onOpenLocalHarness} />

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
          modelRoles={() => modelRoles()}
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
          onOverrideProvider={(p) => {
            overrideProvider.set(p as ProviderSummaryExtended);
          }}
          onOpenTemplateDialog={(mode) => {
            templateInitialMode.set(mode);
            templateDialogOpen.set(true);
          }}
          onRolesUpdated={(roles) => modelRoles.set(roles)}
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
        <ProviderUsageSubpane usageLimits={() => usageLimits()} />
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

      {/* ZC-20: Model Override Dialog */}
      <ModelOverrideDialog
        open={Boolean(overrideProvider())}
        provider={overrideProvider()}
        onClose={() => overrideProvider.set(null)}
        onSaved={() => {
          void loadAll(false);
        }}
      />

      {/* ZC-28: Zero-Secret Template & Cross-Instance Copy Dialog */}
      <TemplateTransferDialog
        open={templateDialogOpen()}
        initialMode={templateInitialMode()}
        providers={() => providers()}
        modelRoles={() => modelRoles()}
        onClose={() => templateDialogOpen.set(false)}
        onImported={() => loadAll(false)}
      />
    </View>
  );
}
