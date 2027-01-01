/**
 * ProvidersSettingsPane — Instance-scoped PG17 LLM Providers orchestrator:
 * provider list with inline Vault-safe enable switch, dual-mode probe (TTFT + total latency),
 * 3-way concurrent speed test, redacted diagnostic copy, server-side Vault re-seal clone,
 * delete cascade warning, role-based model routing, local Ollama/Env Dry-Run import,
 * zero-secret template export/import, and 3-field quick editor (ZC-10 / ZC-20 / ZC-22 / ZC-28 / ZC-30).
 */
import { cleanup, Clipboard, effect, type JSX, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { type MessageKey, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServerId, pushToast, triggerDataRefresh } from "../../lib/store";
import type {
  LocalImportDryRunResult,
  ModelOverrideConfig,
  ModelRoleAssignments,
  ModelRoleKind,
  ProviderKind,
  ProviderProbeMode,
  ProviderSummary,
  ProviderTestResponse,
} from "../../lib/types";
import {
  animateLayout,
  G2,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import { ProviderEditorForm } from "./FallbackChainSubpane";
import {
  LocalImportDryRunDialog,
  ModelOverrideDialog,
  ZeroSecretTemplateDialog,
} from "./ModelOverrideDialog";
import {
  buildRedactedDiagnostics,
  exportZeroSecretTemplate,
  runConcurrentProbes,
} from "./providerPresets";
import { ModelRolesCard } from "./ProviderUsageSubpane";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export interface ProvidersSettingsPaneProps {
  readOnly?: boolean;
}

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

  const formOpen = signal(false);
  const editingProvider = signal<ProviderSummary | null>(null);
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

  const cancelInFlight = () => {
    batchAbortCtrl?.abort();
    batchAbortCtrl = null;
    loadAbortCtrl?.abort();
    loadAbortCtrl = null;
    batchTesting.set(false);
  };

  cleanup(() => cancelInFlight());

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
    } catch (err) {
      if (!ctrl.signal.aborted) loadError.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (!ctrl.signal.aborted) loading.set(false);
    }
  };

  // ZC-30: Switching activeServerId immediately invalidates unsaved drafts & reloads cleanly
  effect(() => {
    void activeServerId();
    cancelInFlight();
    formOpen.set(false);
    editingProvider.set(null);
    overrideSession.set(null);
    probeResults.set({});
    importDialogOpen.set(false);
    templateDialogOpen.set(false);
    void loadAll();
  });

  const kindLabel = (kind: ProviderKind): string =>
    t(`settings.providers.kind.${kind}` as MessageKey);

  const handleToggleEnabled = async (prov: ProviderSummary, enabled: boolean) => {
    if (isReadOnly()) return;
    try {
      const updated = await apiClient.updateProvider(prov.id, { enabled });
      providers.update((list) => list.map((p) => (p.id === prov.id ? updated : p)));
      triggerDataRefresh();
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const runProbeForProvider = async (prov: ProviderSummary, mode: ProviderProbeMode = "inference") => {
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
              title: t("settings.providers.testFailed", { msg: res.message || res.error_code || "Error" }),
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
            return await apiClient.testProvider(prov.id, { mode: "inference", model: prov.default_model });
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
      await loadAll();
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
      pushToast({ title: t("settings.providers.deletedToast", { name: target.name }), severity: "neutral" });
      deleteTarget.set(null);
      await loadAll();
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
    const json = exportZeroSecretTemplate(providers());
    try {
      await Clipboard.writeText(json);
    } catch {
      // headless fallback
    }
    pushToast({ title: t("settings.import.templateExported"), severity: "success" });
  };

  const referencedRolesForProvider = (providerId: string): ModelRoleKind[] => {
    const roles = roleAssignments();
    return MODEL_ROLES.filter((r) => roles[r]?.provider_id === providerId);
  };

  return (
    <View testID="providers-settings-pane" class="gap-5">
      {/* Header Row */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <Text class="text-2xl font-semibold text-foreground">{t("settings.providers.title")}</Text>
        <View class="flex-row items-center gap-1.5 flex-wrap">
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("settings.providers.test")}
            busy={batchTesting()}
            disabled={providers().filter((p) => p.enabled).length === 0}
            testID="providers-batch-test-btn"
            onPress={() => void handleBatchSpeedTest()}
          />
          <If when={!isReadOnly()}>
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.import.scanLocal")}
              busy={scanningLocal()}
              testID="providers-scan-local-btn"
              onPress={() => void handleScanLocal()}
            />
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.import.exportTemplate")}
              testID="providers-export-template-btn"
              onPress={() => void handleExportTemplate()}
            />
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.mcp.importJson")}
              testID="providers-import-template-btn"
              onPress={() => templateDialogOpen.set(true)}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.providers.add")}
              testID="providers-add-btn"
              onPress={() => {
                editingProvider.set(null);
                animateLayout(180);
                formOpen.set(true);
              }}
            />
          </If>
        </View>
      </View>

      <If when={Boolean(loadError())}>
        <View style={G2} class="rounded-[12px] bg-surface px-4 py-3">
          <Text class="text-xs text-destructive">{loadError()}</Text>
        </View>
      </If>

      {/* 3-Field Quick Create / Edit Form */}
      <If when={formOpen()}>
        <ProviderEditorForm
          editingProvider={editingProvider()}
          readOnly={isReadOnly()}
          onClose={() => {
            formOpen.set(false);
            editingProvider.set(null);
          }}
          onSaved={loadAll}
          onEditModelOverride={(modelId, initial, onApply) =>
            overrideSession.set({ modelId, initial, onApply })
          }
        />
      </If>

      {/* Providers List */}
      <If
        when={providers().length > 0}
        else={
          <If when={!loading() && !formOpen()}>
            <ToneEmpty
              title={t("settings.providers.empty")}
              description={t("settings.providers.emptyDesc")}
              actionLabel={!isReadOnly() ? t("settings.providers.add") : undefined}
              onAction={
                !isReadOnly()
                  ? () => {
                      editingProvider.set(null);
                      formOpen.set(true);
                    }
                  : undefined
              }
            />
          </If>
        }
      >
        <View
          style={G2}
          testID="providers-list"
          class={`rounded-[16px] bg-surface overflow-hidden ${settingsHighlightAnchor() === "providers-list" ? "outline-2 outline-ring" : ""}`}
        >
          <Each of={providers()} key={(p) => p.id}>
            {(prov, idx) => {
              const probe = () => probeResults()[prov().id] ?? null;
              const isProbing = () => probingIds().includes(prov().id);
              const overrideCount = () => Object.keys(prov().model_overrides ?? {}).length;
              return (
                <View
                  testID={`provider-row-${prov().id}`}
                  class={`px-4 py-3 gap-2 ${idx() < providers().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-2 flex-wrap">
                        <Text class="text-sm font-medium text-foreground truncate">{prov().name}</Text>
                        <ToneBadge label={kindLabel(prov().kind)} tone="neutral" />
                        <If when={prov().is_default}>
                          <ToneBadge label={t("settings.providers.defaultBadge")} tone="accent" />
                        </If>
                        <If when={overrideCount() > 0}>
                          <ToneBadge label={`${t("settings.providers.overrideBadge")} ${overrideCount()}`} tone="accent" />
                        </If>
                      </View>
                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                        {`${prov().base_url} · ${prov().default_model}`}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1 shrink-0">
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={t("settings.providers.testInference")}
                        busy={isProbing()}
                        testID={`provider-test-inf-${prov().id}`}
                        onPress={() => void runProbeForProvider(prov(), "inference")}
                      />
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={t("settings.providers.testModels")}
                        disabled={isProbing()}
                        testID={`provider-test-models-${prov().id}`}
                        onPress={() => void runProbeForProvider(prov(), "models")}
                      />
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={t("common.edit")}
                        testID={`provider-edit-${prov().id}`}
                        onPress={() => {
                          editingProvider.set(prov());
                          animateLayout(180);
                          formOpen.set(true);
                        }}
                      />
                      <If when={!isReadOnly()}>
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          label={t("settings.providers.clone")}
                          testID={`provider-clone-${prov().id}`}
                          onPress={() => {
                            cloneName.set(`${prov().name} Copy`);
                            cloneTarget.set(prov());
                          }}
                        />
                        <ToneSwitch
                          size="sm"
                          checked={prov().enabled}
                          accessibilityLabel={prov().name}
                          testID={`provider-switch-${prov().id}`}
                          onChange={(checked) => void handleToggleEnabled(prov(), checked)}
                        />
                        <ToneButton
                          variant="ghost"
                          size="icon"
                          accessibilityLabel={t("settings.providers.delete")}
                          testID={`provider-delete-${prov().id}`}
                          onPress={() => deleteTarget.set(prov())}
                        >
                          <ToneIcon name="trash-2" size={14} class="tint-ink-tertiary" />
                        </ToneButton>
                      </If>
                    </View>
                  </View>

                  <If when={Boolean(probe())}>
                    <View class="rounded-[10px] bg-background px-3 py-2 flex-row items-center justify-between gap-2 flex-wrap">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-2 flex-wrap">
                          <ToneBadge
                            label={
                              probe()!.ok
                                ? `TTFT ${probe()!.ttft_ms ?? probe()!.latency_ms}ms · ${probe()!.latency_ms}ms`
                                : `${probe()!.error_code ?? "ERROR"}${probe()!.http_status ? ` (${probe()!.http_status})` : ""}`
                            }
                            tone={probe()!.ok ? "success" : "danger"}
                          />
                          <If when={Boolean(probe()!.upstream_request_id)}>
                            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                              {`req:${probe()!.upstream_request_id}`}
                            </Text>
                          </If>
                        </View>
                        <If when={!probe()!.ok}>
                          <Text class="text-xs text-destructive truncate">
                            {probe()!.remediation || probe()!.message}
                          </Text>
                        </If>
                      </View>
                      <If when={!probe()!.ok}>
                        <ToneCopyButton
                          text={() => buildRedactedDiagnostics(prov(), probe()!)}
                          label={t("settings.providers.copyDiagnostics")}
                          copiedLabel={t("settings.diag.copied")}
                          testID={`provider-copy-diag-${prov().id}`}
                        />
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* Role-Based Model Assignments (`ZC-22`) */}
      <ModelRolesCard
        providers={providers()}
        assignments={roleAssignments()}
        readOnly={isReadOnly()}
        onChange={(next) => roleAssignments.set(next)}
      />

      {/* Dialogs */}
      <ModelOverrideDialog
        open={Boolean(overrideSession())}
        modelId={overrideSession()?.modelId ?? ""}
        initialOverride={overrideSession()?.initial ?? null}
        readOnly={isReadOnly()}
        onClose={() => overrideSession.set(null)}
        onSave={(modelId, nextOverride) => {
          overrideSession()?.onApply(nextOverride);
          pushToast({ title: t("settings.providers.overrideSaved", { model: modelId }), severity: "success" });
        }}
      />

      <ToneDialog
        open={Boolean(cloneTarget())}
        title={t("settings.providers.cloneTitle")}
        description={t("settings.providers.cloneDesc", { name: cloneTarget()?.name ?? "" })}
        testID="provider-clone-dialog"
        onClose={() => cloneTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={() => cloneTarget.set(null)} />
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.providers.clone")}
              busy={cloning()}
              testID="provider-clone-confirm-btn"
              onPress={() => void handleConfirmClone()}
            />
          </>
        }
      >
        <ToneInput
          label={t("settings.providers.nameLabel")}
          value={cloneName()}
          testID="provider-clone-name-input"
          onChange={(v) => cloneName.set(v)}
        />
      </ToneDialog>

      <ToneDialog
        open={Boolean(deleteTarget())}
        role="alertdialog"
        title={t("settings.providers.deleteTitle")}
        description={t("settings.providers.deleteDesc", { name: deleteTarget()?.name ?? "" })}
        testID="provider-delete-dialog"
        onClose={() => deleteTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={() => deleteTarget.set(null)} />
            <ToneButton
              variant="danger"
              size="sm"
              label={t("settings.providers.confirmDelete")}
              busy={deleting()}
              testID="provider-delete-confirm-btn"
              onPress={() => void handleConfirmDelete()}
            />
          </>
        }
      >
        <If when={Boolean(deleteTarget() && referencedRolesForProvider(deleteTarget()!.id).length > 0)}>
          <View style={G2} class="rounded-[10px] bg-warning/15 px-3 py-2">
            <Text class="text-xs text-attention">
              {`${t("settings.modelRoles.title")}: ${referencedRolesForProvider(deleteTarget()?.id ?? "")
                .map((r) => t(`settings.modelRoles.role.${r}` as MessageKey))
                .join(", ")}`}
            </Text>
          </View>
        </If>
      </ToneDialog>

      <LocalImportDryRunDialog
        open={importDialogOpen()}
        result={importResult()}
        existingProviders={providers()}
        readOnly={isReadOnly()}
        onClose={() => importDialogOpen.set(false)}
        onImported={loadAll}
      />

      <ZeroSecretTemplateDialog
        open={templateDialogOpen()}
        existingProviders={providers()}
        readOnly={isReadOnly()}
        onClose={() => templateDialogOpen.set(false)}
        onImported={loadAll}
      />
    </View>
  );
}
