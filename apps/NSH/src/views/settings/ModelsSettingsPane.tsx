/**
 * ModelsSettingsPane — Clean separation-of-concerns Models & Providers hub:
 * - Level 1 (Home): Default preferences + Minimal Providers list + 4 dedicated secondary-page entries
 * - Level 2 (Subpages): Provider Detail, Template Picker -> Create, Role Routing, Fallback Chain,
 *   Local Models, and All Models Catalog.
 * Zero KPI banner, zero segmented tabs, single primary CTA, zero redundant copy.
 */
import { cleanup, Clipboard, effect, type JSX, signal, View } from "nsh";
import { hydrateAiSettingsPrefs } from "../../lib/aiSettingsPrefs";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { activeServerId, pushToast, triggerDataRefresh } from "../../lib/store";
import type {
  FallbackProfile,
  GatewayModelItem,
  LocalIntelligenceDiscoveryResult,
  LocalImportDryRunResult,
  ModelOverrideConfig,
  ModelRoleAssignments,
  ModelRoleKind,
  ProviderSummary,
  ProviderTestResponse,
} from "../../lib/types";
import { animateAgentLayout } from "../agent/motionPresets";
import { FallbackChainSubpane } from "./FallbackChainSubpane";
import { LocalDiscoverySubpane } from "./LocalDiscoverySubpane";
import { ModelCatalogSubpane } from "./ModelCatalogSubpane";
import {
  LocalImportDryRunDialog,
  ModelOverrideDialog,
  ZeroSecretTemplateDialog,
} from "./ModelOverrideDialog";
import { ModelRolesSubpane } from "./ModelRolesSubpane";
import { ModelsHomeView } from "./ModelsHomeView";
import { ProviderCloneDeleteDialogs } from "./ProviderCloneDeleteDialogs";
import { ProviderCreateView } from "./ProviderCreateView";
import { ProviderDetailView } from "./ProviderDetailView";
import { exportZeroSecretTemplate, runConcurrentProbes } from "./providerPresets";
import { ProviderTemplatePickerView } from "./ProviderTemplatePickerView";
import type { ProviderTemplate } from "./providerTemplates";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export interface ModelsSettingsPaneProps {
  readOnly?: boolean;
}

type ModelsViewState =
  | { kind: "home" }
  | { kind: "templates" }
  | { kind: "create"; template: ProviderTemplate | null }
  | { kind: "detail"; providerId: string }
  | { kind: "roles" }
  | { kind: "fallback" }
  | { kind: "discovery" }
  | { kind: "catalog" };

interface ActiveOverrideSession {
  modelId: string;
  initial: ModelOverrideConfig | null;
  onApply: (next: ModelOverrideConfig | null) => void;
}

const MODEL_ROLES: readonly ModelRoleKind[] = ["default", "title", "compact", "subagent"];

function isLocalServerOnline(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "online" || normalized === "running" || normalized === "healthy";
}

export function ModelsSettingsPane(props?: ModelsSettingsPaneProps): JSX.Element {
  const view = signal<ModelsViewState>({ kind: "home" });
  const providers = signal<ProviderSummary[]>([]);
  const gatewayModels = signal<GatewayModelItem[]>([]);
  const roleAssignments = signal<ModelRoleAssignments>({});
  const fallbackProfiles = signal<FallbackProfile[]>([]);
  const discovery = signal<LocalIntelligenceDiscoveryResult | null>(null);

  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const scanningDiscovery = signal(false);
  const scanningLocal = signal(false);
  const batchTesting = signal(false);
  const probeResults = signal<Record<string, ProviderTestResponse>>({});

  const overrideSession = signal<ActiveOverrideSession | null>(null);
  const cloneTarget = signal<ProviderSummary | null>(null);
  const cloneName = signal("");
  const cloning = signal(false);
  const deleteTarget = signal<ProviderSummary | null>(null);
  const deleting = signal(false);
  const importDialogOpen = signal(false);
  const importResult = signal<LocalImportDryRunResult | null>(null);
  const templateDialogOpen = signal(false);

  let loadAbortCtrl: AbortController | null = null;
  let batchAbortCtrl: AbortController | null = null;
  const isReadOnly = () => Boolean(props?.readOnly);

  const navigateView = (next: ModelsViewState) => {
    animateAgentLayout(150);
    view.set(next);
  };

  const stopEsc = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
    const cur = view();
    if (cur.kind === "home") return false;
    if (cur.kind === "create") {
      navigateView({ kind: "templates" });
      return true;
    }
    navigateView({ kind: "home" });
    return true;
  });

  const cancelInFlight = () => {
    loadAbortCtrl?.abort();
    loadAbortCtrl = null;
    batchAbortCtrl?.abort();
    batchAbortCtrl = null;
    batchTesting.set(false);
  };

  cleanup(() => {
    stopEsc();
    cancelInFlight();
  });

  const loadAll = async (forceDiscovery = false) => {
    loadAbortCtrl?.abort();
    const ctrl = new AbortController();
    loadAbortCtrl = ctrl;
    loading.set(true);
    loadError.set(null);
    try {
      const [, providerList, modelsRes, sysSettings, discRes, fbList] = await Promise.all([
        hydrateAiSettingsPrefs().catch(() => undefined),
        apiClient.listProviders(ctrl.signal),
        apiClient
          .listGatewayModels()
          .catch(() => ({ models: [] as GatewayModelItem[] })),
        apiClient.getSystemSettings(ctrl.signal).catch(() => null),
        nativeBridge
          .nodeDiscover(forceDiscovery)
          .catch(() => null as LocalIntelligenceDiscoveryResult | null),
        nativeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]),
      ]);
      if (ctrl.signal.aborted) return;
      const sorted = [...(Array.isArray(providerList) ? providerList : [])].sort(
        (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0),
      );
      providers.set(sorted);
      gatewayModels.set(Array.isArray(modelsRes?.models) ? modelsRes.models : []);
      if (sysSettings) roleAssignments.set({ ...(sysSettings.model_roles ?? {}) });
      if (discRes) discovery.set(discRes);
      fallbackProfiles.set(Array.isArray(fbList) ? fbList : []);
    } catch (err) {
      if (!ctrl.signal.aborted) {
        loadError.set(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!ctrl.signal.aborted) loading.set(false);
    }
  };

  effect(() => {
    void activeServerId();
    queueMicrotask(() => {
      cancelInFlight();
      view.set({ kind: "home" });
      overrideSession.set(null);
      probeResults.set({});
      importDialogOpen.set(false);
      templateDialogOpen.set(false);
      void loadAll(false);
    });
  });

  effect(() => {
    const anchor = settingsHighlightAnchor();
    if (!anchor) return;
    queueMicrotask(() => {
      if (anchor === "model-roles") view.set({ kind: "roles" });
      else if (anchor === "fallback-chain") view.set({ kind: "fallback" });
      else if (anchor === "local-discovery") view.set({ kind: "discovery" });
      else if (anchor === "model-catalog") view.set({ kind: "catalog" });
      else if (anchor === "providers-list" || anchor === "providers-import") {
        view.set({ kind: "home" });
      }
    });
  });

  const handleToggleEnabled = async (prov: ProviderSummary, enabled: boolean) => {
    if (isReadOnly()) return;
    try {
      const updated = await apiClient.updateProvider(prov.id, { enabled });
      providers.set(providers().map((p) => (p.id === prov.id ? updated : p)));
      triggerDataRefresh();
      const modelsRes = await apiClient
        .listGatewayModels()
        .catch(() => ({ models: [] as GatewayModelItem[] }));
      gatewayModels.set(Array.isArray(modelsRes?.models) ? modelsRes.models : []);
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleBatchSpeedTest = async () => {
    const enabledList = providers().filter((p) => p.enabled);
    if (enabledList.length === 0) return;
    batchAbortCtrl?.abort();
    const ctrl = new AbortController();
    batchAbortCtrl = ctrl;
    batchTesting.set(true);
    try {
      await runConcurrentProbes(
        enabledList,
        3,
        async (prov) => {
          try {
            return await apiClient.testProvider(prov.id, {
              mode: "inference",
              model: prov.default_model,
            });
          } catch (err) {
            return {
              ok: false,
              latency_ms: 0,
              message: err instanceof Error ? err.message : String(err),
              probe_mode: "inference" as const,
              tested_model: prov.default_model,
            };
          }
        },
        ctrl.signal,
        (prov, res) => probeResults.update((prev) => ({ ...prev, [prov.id]: res })),
      );
    } finally {
      if (!ctrl.signal.aborted) batchTesting.set(false);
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

  const handleScanLocalEnv = async () => {
    if (isReadOnly()) return;
    scanningLocal.set(true);
    try {
      const res = await nativeBridge.discoveryImportProbe({
        existingNames: providers().map((p) => p.name),
        existingBaseUrls: providers().map((p) => p.base_url),
        forceRefresh: true,
      });
      importResult.set(res);
      importDialogOpen.set(true);
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      scanningLocal.set(false);
    }
  };

  const handleExportTemplate = async () => {
    try {
      await Clipboard.writeText(exportZeroSecretTemplate(providers()));
    } catch {
      // headless fallback
    }
    pushToast({ title: t("settings.import.templateExported"), severity: "success" });
  };

  const handleConfirmClone = async () => {
    const target = cloneTarget();
    if (!target || isReadOnly()) return;
    cloning.set(true);
    try {
      const created = await apiClient.cloneProvider(target.id, {
        name: cloneName().trim() || `${target.name} Copy`,
        enabled: true,
      });
      pushToast({
        title: t("settings.providers.cloneSuccess", { name: created.name }),
        description: t("settings.providers.cloneSecretNote"),
        severity: "success",
      });
      cloneTarget.set(null);
      await loadAll(false);
      navigateView({ kind: "detail", providerId: created.id });
      triggerDataRefresh();
    } catch (err) {
      pushToast({
        title: t("common.createFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      cloning.set(false);
    }
  };

  const handleConfirmDelete = async () => {
    const target = deleteTarget();
    if (!target || isReadOnly()) return;
    deleting.set(true);
    try {
      await apiClient.deleteProvider(target.id);
      pushToast({
        title: t("settings.providers.deletedToast", { name: target.name }),
        severity: "neutral",
      });
      deleteTarget.set(null);
      const cur = view();
      if (cur.kind === "detail" && cur.providerId === target.id) {
        navigateView({ kind: "home" });
      }
      await loadAll(false);
      triggerDataRefresh();
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      deleting.set(false);
    }
  };

  const referencedRolesForProvider = (providerId: string): ModelRoleKind[] => {
    const roles = roleAssignments();
    return MODEL_ROLES.filter((r) => roles[r]?.provider_id === providerId);
  };

  const activeDetailProvider = (): ProviderSummary | null => {
    const cur = view();
    if (cur.kind !== "detail") return null;
    return providers().find((p) => p.id === cur.providerId) ?? null;
  };

  const customRolesCount = () =>
    MODEL_ROLES.filter((r) => {
      const cfg = roleAssignments()[r];
      return Boolean(cfg?.provider_id || cfg?.model || cfg?.reasoning_effort);
    }).length;

  const onlineLocalServersCount = () =>
    (discovery()?.local_models ?? []).filter((s) => isLocalServerOnline(s.status)).length;

  const rolesSummary = () =>
    customRolesCount() > 0
      ? t("settings.models.summary.customCount", { count: String(customRolesCount()) })
      : t("settings.models.summary.default");

  const fallbackSummary = () =>
    fallbackProfiles().length > 0
      ? t("settings.models.summary.nodesCount", { count: String(fallbackProfiles().length) })
      : t("settings.models.summary.notConfigured");

  const discoverySummary = () =>
    t("settings.models.summary.onlineCount", { count: String(onlineLocalServersCount()) });

  const catalogSummary = () =>
    t("settings.models.summary.modelsCount", { count: String(gatewayModels().length) });

  return (
    <View testID="models-settings-pane" class="gap-5">
      {/* Level 1: Minimal Home */}
      <If when={view().kind === "home"}>
        <ModelsHomeView
          providers={() => providers()}
          gatewayModels={() => gatewayModels()}
          loading={() => loading()}
          loadError={() => loadError()}
          probeResults={() => probeResults()}
          batchTesting={() => batchTesting()}
          readOnly={isReadOnly()}
          rolesSummary={rolesSummary}
          fallbackSummary={fallbackSummary}
          discoverySummary={discoverySummary}
          catalogSummary={catalogSummary}
          onRefresh={() => void loadAll(true)}
          onBatchTest={() => void handleBatchSpeedTest()}
          onExportTemplate={() => void handleExportTemplate()}
          onOpenImportTemplate={() => templateDialogOpen.set(true)}
          onOpenAdd={() => navigateView({ kind: "templates" })}
          onOpenDetail={(providerId) => navigateView({ kind: "detail", providerId })}
          onToggleEnabled={(prov, enabled) => void handleToggleEnabled(prov, enabled)}
          onOpenRoles={() => navigateView({ kind: "roles" })}
          onOpenFallback={() => navigateView({ kind: "fallback" })}
          onOpenDiscovery={() => navigateView({ kind: "discovery" })}
          onOpenCatalog={() => navigateView({ kind: "catalog" })}
        />
      </If>

      {/* Level 2: Provider Template Picker */}
      <If when={view().kind === "templates"}>
        <ProviderTemplatePickerView
          onBack={() => navigateView({ kind: "home" })}
          onPick={(tpl) => navigateView({ kind: "create", template: tpl })}
        />
      </If>

      {/* Level 3: Provider Create Form */}
      <If when={view().kind === "create"}>
        <ProviderCreateView
          template={
            view().kind === "create"
              ? (view() as { kind: "create"; template: ProviderTemplate | null }).template
              : null
          }
          readOnly={isReadOnly()}
          onBack={() => navigateView({ kind: "templates" })}
          onCreated={async () => {
            await loadAll(false);
            navigateView({ kind: "home" });
          }}
        />
      </If>

      {/* Level 2: Provider Detail */}
      <If when={view().kind === "detail" && activeDetailProvider() !== null}>
        <ProviderDetailView
          provider={activeDetailProvider()!}
          readOnly={isReadOnly()}
          onBack={() => navigateView({ kind: "home" })}
          onSaved={() => loadAll(false)}
          onToggleEnabled={handleToggleEnabled}
          onRequestClone={(prov) => {
            cloneName.set(`${prov.name} Copy`);
            cloneTarget.set(prov);
          }}
          onRequestDelete={(prov) => deleteTarget.set(prov)}
          onEditModelOverride={(modelId, initial, onApply) =>
            overrideSession.set({ modelId, initial, onApply })
          }
        />
      </If>

      {/* Level 2: Role Routing */}
      <If when={view().kind === "roles"}>
        <ModelRolesSubpane
          providers={() => providers()}
          assignments={() => roleAssignments()}
          readOnly={isReadOnly()}
          onChange={(next) => roleAssignments.set(next)}
          onBack={() => navigateView({ kind: "home" })}
        />
      </If>

      {/* Level 2: Fallback Chain */}
      <If when={view().kind === "fallback"}>
        <FallbackChainSubpane
          readOnly={false}
          onBack={() => navigateView({ kind: "home" })}
          onProfilesChanged={(list) => fallbackProfiles.set(list)}
        />
      </If>

      {/* Level 2: Local Models Discovery & Env Import */}
      <If when={view().kind === "discovery"}>
        <LocalDiscoverySubpane
          providers={() => providers()}
          discovery={() => discovery()}
          scanning={() => scanningDiscovery()}
          scanningEnv={() => scanningLocal()}
          readOnly={isReadOnly()}
          onBack={() => navigateView({ kind: "home" })}
          onRescan={() => void handleRescanDiscovery()}
          onScanEnvImport={() => void handleScanLocalEnv()}
          onMutated={() => loadAll(false)}
        />
      </If>

      {/* Level 2: All Models Catalog */}
      <If when={view().kind === "catalog"}>
        <ModelCatalogSubpane
          gatewayModels={() => gatewayModels()}
          onBack={() => navigateView({ kind: "home" })}
        />
      </If>

      {/* Shared Dialogs */}
      <ModelOverrideDialog
        open={Boolean(overrideSession())}
        modelId={overrideSession()?.modelId ?? ""}
        initialOverride={overrideSession()?.initial ?? null}
        readOnly={isReadOnly()}
        onClose={() => overrideSession.set(null)}
        onSave={(modelId, nextOverride) => {
          overrideSession()?.onApply(nextOverride);
          pushToast({
            title: t("settings.providers.overrideSaved", { model: modelId }),
            severity: "success",
          });
        }}
      />

      <ProviderCloneDeleteDialogs
        cloneTarget={() => cloneTarget()}
        cloneName={() => cloneName()}
        cloning={() => cloning()}
        onChangeCloneName={(v) => cloneName.set(v)}
        onCloseClone={() => cloneTarget.set(null)}
        onConfirmClone={() => void handleConfirmClone()}
        deleteTarget={() => deleteTarget()}
        deleting={() => deleting()}
        referencedRolesForProvider={referencedRolesForProvider}
        onCloseDelete={() => deleteTarget.set(null)}
        onConfirmDelete={() => void handleConfirmDelete()}
      />

      <LocalImportDryRunDialog
        open={importDialogOpen()}
        result={importResult()}
        existingProviders={providers()}
        readOnly={isReadOnly()}
        onClose={() => importDialogOpen.set(false)}
        onImported={() => loadAll(false)}
      />

      <ZeroSecretTemplateDialog
        open={templateDialogOpen()}
        existingProviders={providers()}
        readOnly={isReadOnly()}
        onClose={() => templateDialogOpen.set(false)}
        onImported={() => loadAll(false)}
      />
    </View>
  );
}
