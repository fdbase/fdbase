/**
 * ProvidersSettingsPane — ZCode / `dsh-provider-studio` 4-level provider management orchestrator:
 *   1. List (`ProviderListSection`)
 *   2. Templates (`ProviderTemplatePickerView`)
 *   3. Create (`ProviderCreateView`)
 *   4. Detail (`ProviderDetailView`)
 */
import { cleanup, Clipboard, effect, type JSX, signal, View } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServerId, pushToast, triggerDataRefresh } from "../../lib/store";
import type {
  LocalImportDryRunResult,
  ModelOverrideConfig,
  ModelRoleAssignments,
  ModelRoleKind,
  ProviderProbeMode,
  ProviderSummary,
  ProviderTestResponse,
} from "../../lib/types";
import { animateLayout } from "../../ui";
import {
  LocalImportDryRunDialog,
  ModelOverrideDialog,
  ZeroSecretTemplateDialog,
} from "./ModelOverrideDialog";
import { ProviderCloneDeleteDialogs } from "./ProviderCloneDeleteDialogs";
import { ProviderCreateView } from "./ProviderCreateView";
import { ProviderDetailView } from "./ProviderDetailView";
import { ProviderListSection } from "./ProviderListSection";
import { exportZeroSecretTemplate, runConcurrentProbes } from "./providerPresets";
import { ProviderTemplatePickerView } from "./ProviderTemplatePickerView";
import type { ProviderTemplate } from "./providerTemplates";
import { ModelRolesCard } from "./ProviderUsageSubpane";

export interface ProvidersPaneActions {
  openAdd: () => void;
  reload: () => void;
}

export interface ProvidersSettingsPaneProps {
  readOnly?: boolean;
  embedded?: boolean;
  hideModelRoles?: boolean;
  onRegisterActions?: (actions: ProvidersPaneActions | null) => void;
  onProvidersChanged?: (providers: ProviderSummary[]) => void;
  onSubViewChange?: (inSubView: boolean) => void;
}

type StudioLevel =
  | { kind: "list" }
  | { kind: "templates" }
  | { kind: "create"; template: ProviderTemplate | null }
  | { kind: "detail"; providerId: string };

const MODEL_ROLES: readonly ModelRoleKind[] = ["default", "title", "compact", "subagent"];

interface ActiveOverrideSession {
  modelId: string;
  initial: ModelOverrideConfig | null;
  onApply: (next: ModelOverrideConfig | null) => void;
}

export function ProvidersSettingsPane(props?: ProvidersSettingsPaneProps): JSX.Element {
  const providers = signal<ProviderSummary[]>([]);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const probeResults = signal<Record<string, ProviderTestResponse>>({});
  const probingIds = signal<string[]>([]);
  const batchTesting = signal(false);

  const level = signal<StudioLevel>({ kind: "list" });
  const overrideSession = signal<ActiveOverrideSession | null>(null);
  const cloneTarget = signal<ProviderSummary | null>(null);
  const cloneName = signal("");
  const cloning = signal(false);
  const deleteTarget = signal<ProviderSummary | null>(null);
  const deleting = signal(false);

  const roleAssignments = signal<ModelRoleAssignments>({});
  const importDialogOpen = signal(false);
  const scanningLocal = signal(false);
  const importResult = signal<LocalImportDryRunResult | null>(null);
  const templateDialogOpen = signal(false);

  let batchAbortCtrl: AbortController | null = null;
  let loadAbortCtrl: AbortController | null = null;
  const isReadOnly = () => Boolean(props?.readOnly);

  const navigateLevel = (next: StudioLevel) => {
    animateLayout(160);
    level.set(next);
    props?.onSubViewChange?.(next.kind !== "list");
  };

  const cancelInFlight = () => {
    batchAbortCtrl?.abort();
    batchAbortCtrl = null;
    loadAbortCtrl?.abort();
    loadAbortCtrl = null;
    batchTesting.set(false);
  };

  cleanup(() => {
    cancelInFlight();
    props?.onSubViewChange?.(false);
  });

  const loadAll = async () => {
    loadAbortCtrl?.abort();
    const ctrl = new AbortController();
    loadAbortCtrl = ctrl;
    loading.set(true);
    loadError.set(null);
    try {
      const [list, sys] = await Promise.all([
        apiClient.listProviders(ctrl.signal),
        apiClient.getSystemSettings(ctrl.signal).catch(() => null),
      ]);
      if (ctrl.signal.aborted) return;
      const sorted = [...(Array.isArray(list) ? list : [])].sort(
        (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0),
      );
      providers.set(sorted);
      if (sys) roleAssignments.set({ ...(sys.model_roles ?? {}) });
      return sorted;
    } catch (err) {
      if (!ctrl.signal.aborted) loadError.set(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (!ctrl.signal.aborted) loading.set(false);
    }
  };

  const reloadAndNotify = async () => {
    const sorted = await loadAll();
    if (sorted) props?.onProvidersChanged?.(sorted);
  };

  effect(() => {
    void activeServerId();
    cancelInFlight();
    level.set({ kind: "list" });
    queueMicrotask(() => props?.onSubViewChange?.(false));
    overrideSession.set(null);
    probeResults.set({});
    importDialogOpen.set(false);
    templateDialogOpen.set(false);
    void loadAll();
  });

  props?.onRegisterActions?.({
    openAdd: () => navigateLevel({ kind: "templates" }),
    reload: () => {
      void loadAll();
    },
  });
  cleanup(() => props?.onRegisterActions?.(null));

  const handleToggleEnabled = async (prov: ProviderSummary, enabled: boolean) => {
    if (isReadOnly()) return;
    try {
      const updated = await apiClient.updateProvider(prov.id, { enabled });
      const nextList = providers().map((p) => (p.id === prov.id ? updated : p));
      providers.set(nextList);
      props?.onProvidersChanged?.(nextList);
      triggerDataRefresh();
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const runProbeForProvider = async (
    prov: ProviderSummary,
    mode: ProviderProbeMode = "inference",
  ) => {
    probingIds.update((ids) => (ids.includes(prov.id) ? ids : [...ids, prov.id]));
    try {
      const res = await apiClient.testProvider(prov.id, { mode, model: prov.default_model });
      probeResults.update((prev) => ({ ...prev, [prov.id]: res }));
      pushToast(
        res.ok
          ? {
              title: t("settings.providers.testPassed", {
                ttft: String(res.ttft_ms ?? res.latency_ms),
                latency: String(res.latency_ms),
              }),
              severity: "success",
            }
          : {
              title: t("settings.providers.testFailed", {
                msg: res.message || res.error_code || "Error",
              }),
              severity: "warning",
            },
      );
    } catch (err) {
      probeResults.update((prev) => ({
        ...prev,
        [prov.id]: {
          ok: false,
          latency_ms: 0,
          message: err instanceof Error ? err.message : String(err),
          probe_mode: mode,
          tested_model: prov.default_model,
        },
      }));
    } finally {
      probingIds.update((ids) => ids.filter((x) => x !== prov.id));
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
          probingIds.update((ids) => (ids.includes(prov.id) ? ids : [...ids, prov.id]));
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
          } finally {
            probingIds.update((ids) => ids.filter((x) => x !== prov.id));
          }
        },
        ctrl.signal,
        (prov, res) => probeResults.update((prev) => ({ ...prev, [prov.id]: res })),
      );
    } finally {
      if (!ctrl.signal.aborted) batchTesting.set(false);
    }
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
      await reloadAndNotify();
      navigateLevel({ kind: "detail", providerId: created.id });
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
      const cur = level();
      if (cur.kind === "detail" && cur.providerId === target.id) {
        navigateLevel({ kind: "list" });
      }
      await reloadAndNotify();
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

  const handleScanLocal = async () => {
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

  const referencedRolesForProvider = (providerId: string): ModelRoleKind[] => {
    const roles = roleAssignments();
    return MODEL_ROLES.filter((r) => roles[r]?.provider_id === providerId);
  };

  const activeDetailProvider = (): ProviderSummary | null => {
    const cur = level();
    if (cur.kind !== "detail") return null;
    return providers().find((p) => p.id === cur.providerId) ?? null;
  };

  return (
    <View testID="providers-settings-pane" class="gap-4">
      <If when={level().kind === "templates"}>
        <ProviderTemplatePickerView
          onBack={() => navigateLevel({ kind: "list" })}
          onPick={(tpl) => navigateLevel({ kind: "create", template: tpl })}
        />
      </If>

      <If when={level().kind === "create"}>
        <ProviderCreateView
          template={
            level().kind === "create"
              ? (level() as { kind: "create"; template: ProviderTemplate | null }).template
              : null
          }
          readOnly={isReadOnly()}
          onBack={() => navigateLevel({ kind: "templates" })}
          onCreated={async () => {
            await reloadAndNotify();
            navigateLevel({ kind: "list" });
          }}
        />
      </If>

      <If when={level().kind === "detail" && activeDetailProvider() !== null}>
        <ProviderDetailView
          provider={activeDetailProvider()!}
          readOnly={isReadOnly()}
          onBack={() => navigateLevel({ kind: "list" })}
          onSaved={reloadAndNotify}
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

      <If when={level().kind === "list"}>
        <View class="gap-5">
          <ProviderListSection
            providers={providers()}
            loading={loading()}
            loadError={loadError()}
            probeResults={probeResults()}
            probingIds={probingIds()}
            batchTesting={batchTesting()}
            scanningLocal={scanningLocal()}
            readOnly={isReadOnly()}
            embedded={props?.embedded}
            onOpenDetail={(providerId) => navigateLevel({ kind: "detail", providerId })}
            onOpenAdd={() => navigateLevel({ kind: "templates" })}
            onToggleEnabled={(prov, enabled) => void handleToggleEnabled(prov, enabled)}
            onProbe={(prov) => void runProbeForProvider(prov, "inference")}
            onBatchTest={() => void handleBatchSpeedTest()}
            onScanLocal={() => void handleScanLocal()}
            onExportTemplate={() => void handleExportTemplate()}
            onOpenImportTemplate={() => templateDialogOpen.set(true)}
          />

          <If when={!props?.hideModelRoles}>
            <ModelRolesCard
              providers={providers()}
              assignments={roleAssignments()}
              readOnly={isReadOnly()}
              onChange={(next) => roleAssignments.set(next)}
            />
          </If>
        </View>
      </If>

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
        onImported={reloadAndNotify}
      />

      <ZeroSecretTemplateDialog
        open={templateDialogOpen()}
        existingProviders={providers()}
        readOnly={isReadOnly()}
        onClose={() => templateDialogOpen.set(false)}
        onImported={reloadAndNotify}
      />
    </View>
  );
}
