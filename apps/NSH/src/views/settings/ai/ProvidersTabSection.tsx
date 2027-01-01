/**
 * ProvidersTabSection — ZC-10/20/22/28 upgraded Providers & Models tab:
 * - Default Chat Preferences + Model Role Assignment (`default_chat`/`fast_auxiliary`/`compaction`/`subagent`)
 * - 3-way concurrent Batch Speed Test (`TTFT ms`, `AbortController` aborted on unmount)
 * - Failed probe card with "Copy Redacted Diag" (strips Key/`Authorization`)
 * - Secret-preserving `ToneSwitch` enable/disable with cascade notice
 * - Server-side cipher Clone, Model Override (`ModelOverrideDialog`), and Zero-Secret Template / Cross-Instance Copy
 * - Local Inference Engine Auto-Discovery
 */
import { cleanup, Clipboard, type JSX, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import {
  bumpAiConfigRevision,
  defaultReasoningEffort,
  preferredDefaultModelId,
  setDefaultReasoningEffort,
  setPreferredDefaultModelId,
} from "../../../lib/aiSettingsPrefs";
import { apiClient } from "../../../lib/api";
import { t } from "../../../lib/i18n";
import { pushToast } from "../../../lib/store";
import type {
  DiscoveredLocalModelDetail,
  DiscoveredLocalModelServer,
  GatewayModelItem,
  LocalIntelligenceDiscoveryResult,
  ProviderKind,
  ProviderSummary,
  ProviderTestResponse,
  ReasoningEffortLevel,
} from "../../../lib/types";
import {
  G2,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../../ui";
import { StyledSelect } from "../../workspace/StyledSelect";
import {
  type ModelRolesConfig,
  type ProviderSummaryExtended,
  settingsApiCompat,
} from "../settingsApiCompat";
import { st } from "../settingsI18n";
import { highlightedSettingAnchor } from "../settingsSearchIndex";
import {
  buildLocalEngineProviderPayload,
  formatByteSize,
  formatCompactTokenCount,
  formatLatencyMs,
  isLocalServerConfigured,
} from "./aiSettingsHelpers";
import {
  buildRedactedProbeDiagnostic,
  runConcurrentBatch,
} from "./providerInputSmartAssist";

export interface ProvidersTabSectionProps {
  providers: () => ProviderSummary[];
  gatewayModels: () => GatewayModelItem[];
  discovery: () => LocalIntelligenceDiscoveryResult | null;
  modelRoles: () => ModelRolesConfig;
  loading: () => boolean;
  scanningDiscovery: () => boolean;
  isAdmin: () => boolean;
  onAddProvider: () => void;
  onEditProvider: (p: ProviderSummary) => void;
  onOverrideProvider: (p: ProviderSummary) => void;
  onOpenTemplateDialog: (mode: "export" | "import" | "cross_instance") => void;
  onRolesUpdated: (roles: ModelRolesConfig) => void;
  onRescanDiscovery: () => void;
  onMutated: () => Promise<void>;
}

function providerKindLabel(kind: ProviderKind): string {
  switch (kind) {
    case "openai_compatible":
      return t("settings.ai.providers.kind.openai_compatible");
    case "anthropic":
      return t("settings.ai.providers.kind.anthropic");
    case "gemini":
      return t("settings.ai.providers.kind.gemini");
    case "ollama":
      return t("settings.ai.providers.kind.ollama");
  }
}

function isLocalServerOnline(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "online" || normalized === "running" || normalized === "healthy";
}

function formatLocalModelDetailMeta(detail: DiscoveredLocalModelDetail): string {
  const parts: string[] = [];
  if (detail.parameter_size) parts.push(detail.parameter_size);
  if (detail.quantization) parts.push(detail.quantization);
  if (detail.size_bytes != null && Number.isFinite(detail.size_bytes) && detail.size_bytes > 0) {
    parts.push(formatByteSize(detail.size_bytes));
  }
  return parts.length > 0 ? `${detail.name} (${parts.join(" · ")})` : detail.name;
}

export function ProvidersTabSection(props: ProvidersTabSectionProps): JSX.Element {
  const catalogExpanded = signal(false);
  const testingId = signal<string | null>(null);
  const batchTesting = signal(false);
  const testResults = signal<Record<string, ProviderTestResponse>>({});
  const mutatingProviderId = signal<string | null>(null);
  const deleteTarget = signal<ProviderSummary | null>(null);
  const deleting = signal(false);
  const importingEngine = signal<string | null>(null);
  const savingRole = signal(false);

  let batchAbortCtrl: AbortController | null = null;
  cleanup(() => {
    if (batchAbortCtrl) {
      batchAbortCtrl.abort();
      batchAbortCtrl = null;
    }
  });

  const effortItems = (): ToneSegmentedItem<ReasoningEffortLevel>[] => [
    { value: "off", label: t("settings.ai.defaults.effort.off") },
    { value: "low", label: t("settings.ai.defaults.effort.low") },
    { value: "medium", label: t("settings.ai.defaults.effort.medium") },
    { value: "high", label: t("settings.ai.defaults.effort.high") },
    { value: "auto", label: t("settings.ai.defaults.effort.auto") },
  ];

  const modelSelectItems = (): SelectItem[] => {
    const items: SelectItem[] = [
      { value: "", title: t("settings.ai.defaults.followGateway") },
    ];
    for (const model of props.gatewayModels()) {
      const label = model.display_name || model.id;
      items.push({
        value: model.id,
        title: model.provider_name ? `${label} · ${model.provider_name}` : label,
      });
    }
    return items;
  };

  const roleSelectItems = (): SelectItem[] => [
    { value: "", title: st("roles.followDefault") },
    ...props.gatewayModels().map((m) => ({
      value: m.id,
      title: m.provider_name ? `${m.display_name || m.id} · ${m.provider_name}` : m.display_name || m.id,
    })),
  ];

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

  const localServers = (): DiscoveredLocalModelServer[] =>
    props.discovery()?.local_models ?? [];

  const handleTestProvider = async (provider: ProviderSummary) => {
    testingId.set(provider.id);
    try {
      const res = await apiClient.testProvider(provider.id);
      testResults.update((prev) => ({ ...prev, [provider.id]: res }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      testResults.update((prev) => ({
        ...prev,
        [provider.id]: { ok: false, latency_ms: 0, message },
      }));
    } finally {
      testingId.set(null);
    }
  };

  // ZC-10: 3-way concurrent batch speed test with AbortController
  const handleBatchSpeedTest = async () => {
    if (batchTesting()) {
      batchAbortCtrl?.abort();
      batchAbortCtrl = null;
      batchTesting.set(false);
      return;
    }
    const list = props.providers();
    if (list.length === 0) return;

    const ctrl = new AbortController();
    batchAbortCtrl = ctrl;
    batchTesting.set(true);
    try {
      await runConcurrentBatch(
        list,
        3,
        async (provider, signal) => {
          try {
            const res = await apiClient.testProvider(provider.id, signal);
            if (!signal.aborted) {
              testResults.update((prev) => ({ ...prev, [provider.id]: res }));
            }
            return res;
          } catch (err) {
            if (signal.aborted) {
              return { ok: false, latency_ms: 0, message: "aborted" };
            }
            const res: ProviderTestResponse = {
              ok: false,
              latency_ms: 0,
              message: err instanceof Error ? err.message : String(err),
            };
            testResults.update((prev) => ({ ...prev, [provider.id]: res }));
            return res;
          }
        },
        ctrl.signal,
      );
    } finally {
      if (batchAbortCtrl === ctrl) {
        batchAbortCtrl = null;
      }
      batchTesting.set(false);
    }
  };

  const handleCopyRedactedDiagnostic = async (
    provider: ProviderSummary,
    res: ProviderTestResponse,
  ) => {
    const diag = buildRedactedProbeDiagnostic(provider, res);
    try {
      await Clipboard.writeText(diag);
    } catch {
      // headless fallback
    }
    pushToast({
      title: st("providers.copiedDiag"),
      severity: "success",
    });
  };

  const handleCloneProvider = async (provider: ProviderSummary) => {
    if (!props.isAdmin()) return;
    mutatingProviderId.set(provider.id);
    try {
      const cloned = await settingsApiCompat.cloneProvider(provider.id);
      bumpAiConfigRevision();
      pushToast({
        title: st("providers.clonedToast", { name: cloned.name }),
        severity: "success",
      });
      await props.onMutated();
    } catch (err) {
      pushToast({
        title: st("providers.cloneFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      mutatingProviderId.set(null);
    }
  };

  const handleSetDefault = async (provider: ProviderSummary) => {
    mutatingProviderId.set(provider.id);
    try {
      await apiClient.updateProvider(provider.id, { is_default: true });
      bumpAiConfigRevision();
      pushToast({
        title: t("settings.ai.providers.defaultSetToast", { name: provider.name }),
        severity: "success",
      });
      await props.onMutated();
    } catch (err) {
      pushToast({
        title: t("settings.ai.providers.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      mutatingProviderId.set(null);
    }
  };

  const handleToggleEnabled = async (provider: ProviderSummary, nextEnabled: boolean) => {
    if (!props.isAdmin()) return;
    mutatingProviderId.set(provider.id);
    try {
      await apiClient.updateProvider(provider.id, { enabled: nextEnabled });
      bumpAiConfigRevision();
      if (!nextEnabled && provider.is_default) {
        pushToast({
          title: st("providers.disableCascadeHint"),
          severity: "neutral",
        });
      }
      await props.onMutated();
    } catch (err) {
      pushToast({
        title: t("settings.ai.providers.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      mutatingProviderId.set(null);
    }
  };

  const handleConfirmDelete = async () => {
    const target = deleteTarget();
    if (!target || deleting()) return;
    deleting.set(true);
    try {
      await apiClient.deleteProvider(target.id);
      bumpAiConfigRevision();
      deleteTarget.set(null);
      pushToast({
        title: t("settings.ai.providers.deletedToast", { name: target.name }),
        severity: "success",
      });
      await props.onMutated();
    } catch (err) {
      pushToast({
        title: t("settings.ai.providers.deleteFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      deleting.set(false);
    }
  };

  const handleImportLocalServer = async (server: DiscoveredLocalModelServer) => {
    importingEngine.set(server.engine);
    try {
      const payload = buildLocalEngineProviderPayload(server);
      await apiClient.createProvider(payload);
      bumpAiConfigRevision();
      pushToast({
        title: t("settings.ai.discovery.importedToast", { engine: payload.name }),
        severity: "success",
      });
      await props.onMutated();
    } catch (err) {
      pushToast({
        title: t("settings.ai.providers.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      importingEngine.set(null);
    }
  };

  const handleRoleChange = async (
    roleKey: keyof ModelRolesConfig,
    value: string,
  ) => {
    if (!props.isAdmin() || savingRole()) return;
    savingRole.set(true);
    try {
      const next: ModelRolesConfig = {
        ...props.modelRoles(),
        [roleKey]: value,
      };
      const saved = await settingsApiCompat.patchModelRoles(next);
      props.onRolesUpdated(saved);
      pushToast({ title: st("roles.savedToast"), severity: "success" });
    } finally {
      savingRole.set(false);
    }
  };

  const hasOverrides = (p: ProviderSummary): boolean => {
    const ext = p as ProviderSummaryExtended;
    return Boolean(
      (ext.model_configs_json && Object.keys(ext.model_configs_json).length > 0) ||
        (ext.extra_headers_json && Object.keys(ext.extra_headers_json).length > 0),
    );
  };

  return (
    <View class="gap-6">
      {/* Section 1: Default Chat Preferences */}
      <View class="gap-2">
        <Text class="text-xs font-medium text-ink-tertiary px-1">
          {t("settings.ai.defaults.section")}
        </Text>

        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
        >
          {/* Row 1: Default Model */}
          <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-4">
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-sm font-medium text-foreground">
                {t("settings.ai.defaults.model")}
              </Text>
              <Text class="text-xs text-ink-tertiary">
                {t("settings.ai.defaults.modelHint")}
              </Text>
              <If when={activeDefaultModel()}>
                {(model) => (
                  <View class="flex-row items-center flex-wrap gap-1.5 pt-0.5">
                    <If when={model().capabilities.thinking}>
                      <ToneBadge
                        label={t("settings.ai.catalog.capThinking")}
                        tone="accent"
                      />
                    </If>
                    <If when={model().capabilities.vision}>
                      <ToneBadge
                        label={t("settings.ai.catalog.capVision")}
                        tone="neutral"
                      />
                    </If>
                    <If when={model().capabilities.tool_use}>
                      <ToneBadge
                        label={t("settings.ai.catalog.capTools")}
                        tone="neutral"
                      />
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
              class="w-[240px] shrink-0"
              onChange={(val) => setPreferredDefaultModelId(val || null)}
            />
          </View>

          {/* Row 2: Default Reasoning Effort */}
          <View class="min-h-[52px] px-4 py-3 border-t border-border flex-row items-center justify-between gap-4">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-sm font-medium text-foreground">
                {t("settings.ai.defaults.reasoning")}
              </Text>
              <Text class="text-xs text-ink-tertiary">
                {t("settings.ai.defaults.reasoningHint")}
              </Text>
            </View>
            <ToneSegmented
              size="sm"
              items={effortItems()}
              value={() => defaultReasoningEffort()}
              accessibilityLabel={t("settings.ai.defaults.reasoning")}
              testID="ai-default-reasoning-segmented"
              class="w-[280px] shrink-0"
              onChange={(next) => setDefaultReasoningEffort(next)}
            />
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
                <Each
                  of={props.gatewayModels()}
                  key={(m) => `${m.provider_id}:${m.id}`}
                >
                  {(model) => (
                    <View class="min-h-[42px] px-4 py-2 border-t border-border flex-row items-center justify-between gap-3">
                      <View class="flex-1 min-w-0 flex-row items-center flex-wrap gap-1.5">
                        <Text class="text-xs font-mono font-medium text-foreground truncate">
                          {model().display_name || model().id}
                        </Text>
                        <If when={model().is_default}>
                          <ToneBadge
                            label={t("settings.ai.providers.defaultBadge")}
                            tone="accent"
                          />
                        </If>
                        <If when={model().capabilities.thinking}>
                          <ToneBadge
                            label={t("settings.ai.catalog.capThinking")}
                            tone="neutral"
                          />
                        </If>
                        <If when={model().capabilities.vision}>
                          <ToneBadge
                            label={t("settings.ai.catalog.capVision")}
                            tone="neutral"
                          />
                        </If>
                        <If when={model().capabilities.tool_use}>
                          <ToneBadge
                            label={t("settings.ai.catalog.capTools")}
                            tone="neutral"
                          />
                        </If>
                      </View>
                      <View class="flex-row items-center gap-3 shrink-0">
                        <If when={model().context_window > 0}>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {formatCompactTokenCount(model().context_window)}
                          </Text>
                        </If>
                        <Text class="text-xs text-ink-secondary">
                          {model().provider_name}
                        </Text>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </If>
        </View>
      </View>

      {/* Section 2: Model Role Assignment (ZC-22) */}
      <If when={props.gatewayModels().length > 0}>
        <View
          testID="ai-model-roles-section"
          class={`gap-2 rounded-[14px] ${
            highlightedSettingAnchor() === "ai-model-roles-section"
              ? "ring-2 ring-primary p-1"
              : ""
          }`}
        >
          <Text class="text-xs font-medium text-ink-tertiary px-1">
            {st("roles.section")}
          </Text>
          <View
            style={G2}
            class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
          >
            {(
              [
                ["default_chat", "roles.default_chat"],
                ["fast_auxiliary", "roles.fast_auxiliary"],
                ["compaction", "roles.compaction"],
                ["subagent", "roles.subagent"],
              ] as const
            ).map(([roleKey, labelKey], idx) => (
              <View
                class={`min-h-[46px] px-4 py-2.5 flex-row items-center justify-between gap-4 ${idx > 0 ? "border-t border-border" : ""}`}
              >
                <Text class="text-xs font-medium text-foreground">
                  {st(labelKey)}
                </Text>
                <If
                  when={props.isAdmin()}
                  else={
                    <Text class="text-xs font-mono text-ink-secondary">
                      {props.modelRoles()[roleKey] || st("roles.followDefault")}
                    </Text>
                  }
                >
                  <StyledSelect
                    items={roleSelectItems()}
                    value={props.modelRoles()[roleKey] ?? ""}
                    accessibilityLabel={st(labelKey)}
                    testID={`ai-role-select-${roleKey}`}
                    class="w-[230px] shrink-0"
                    onChange={(val) => void handleRoleChange(roleKey, val ?? "")}
                  />
                </If>
              </View>
            ))}
          </View>
        </View>
      </If>

      {/* Section 3: Model Providers */}
      <View class="gap-2">
        <View
          testID="ai-template-toolbar"
          class={`flex-row items-center justify-between px-1 gap-2 flex-wrap rounded-[10px] ${
            highlightedSettingAnchor() === "ai-template-toolbar"
              ? "ring-2 ring-primary p-1"
              : ""
          }`}
        >
          <Text class="text-xs font-medium text-ink-tertiary">
            {t("settings.ai.providers.section")}
          </Text>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <If when={props.providers().length > 0}>
              <ToneButton
                variant="secondary"
                size="sm"
                label={
                  batchTesting()
                    ? st("providers.batchStop")
                    : st("providers.batchTest")
                }
                busy={batchTesting()}
                testID="ai-batch-speed-test-btn"
                onPress={() => void handleBatchSpeedTest()}
              />
            </If>
            <ToneButton
              variant="ghost"
              size="sm"
              label={st("template.btn")}
              testID="ai-template-export-btn"
              onPress={() => props.onOpenTemplateDialog("export")}
            />
            <If when={props.isAdmin()}>
              <ToneButton
                variant="ghost"
                size="sm"
                label={st("template.copyCrossInstance")}
                testID="ai-template-cross-btn"
                onPress={() => props.onOpenTemplateDialog("cross_instance")}
              />
            </If>
          </View>
        </View>

        <If when={!props.isAdmin()}>
          <View
            style={G2}
            class="rounded-[12px] bg-tint-group border border-border px-4 py-2.5"
          >
            <Text class="text-xs text-ink-secondary">
              {t("settings.ai.providers.readonlyNotice")}
            </Text>
          </View>
        </If>

        <If when={!props.loading() && props.providers().length === 0}>
          <View
            style={G2}
            class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
          >
            <ToneEmpty
              title={t("settings.ai.providers.emptyTitle")}
              description={t("settings.ai.providers.emptyDesc")}
              actionLabel={
                props.isAdmin() ? t("settings.ai.addProvider") : undefined
              }
              onAction={props.isAdmin() ? props.onAddProvider : undefined}
            />
          </View>
        </If>

        <If when={props.providers().length > 0}>
          <View
            style={G2}
            class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
          >
            <Each of={props.providers()} key={(p) => p.id}>
              {(p, idx) => {
                const testResult = () => testResults()[p().id] ?? null;
                const isMutating = () => mutatingProviderId() === p().id;
                const isTesting = () => testingId() === p().id;
                return (
                  <View
                    testID={`ai-provider-row-${p().id}`}
                    class={`min-h-[56px] px-4 py-3 flex-row items-center justify-between gap-3 ${idx() > 0 ? "border-t border-border" : ""}`}
                  >
                    <View class="flex-1 min-w-0 gap-1">
                      <View class="flex-row items-center flex-wrap gap-1.5">
                        <Text class="text-sm font-medium text-foreground">
                          {p().name}
                        </Text>
                        <If when={p().is_default}>
                          <ToneBadge
                            label={t("settings.ai.providers.defaultBadge")}
                            tone="accent"
                          />
                        </If>
                        <If when={!p().enabled}>
                          <ToneBadge
                            label={t("settings.ai.providers.disabledBadge")}
                            tone="neutral"
                          />
                        </If>
                        <ToneBadge
                          label={providerKindLabel(p().kind)}
                          tone="neutral"
                        />
                        <If when={hasOverrides(p())}>
                          <ToneBadge
                            label={st("override.badgeOverridden")}
                            tone="accent"
                          />
                        </If>
                      </View>

                      <View class="flex-row items-center flex-wrap gap-x-2 gap-y-0.5">
                        <Text class="text-xs font-mono text-ink-secondary">
                          {p().default_model}
                        </Text>
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {t("settings.ai.providers.modelCount", {
                            count: p().models?.length ?? 0,
                          })}
                        </Text>
                        <Text class="text-xs text-ink-tertiary">
                          {p().has_api_key
                            ? t("settings.ai.providers.keySaved")
                            : t("settings.ai.providers.keyMissing")}
                        </Text>
                        <Text class="text-xs font-mono text-ink-tertiary truncate max-w-[260px]">
                          {p().base_url}
                        </Text>
                      </View>

                      <If when={testResult()}>
                        {(res) => (
                          <If
                            when={res().ok}
                            else={
                              <View class="flex-row items-center gap-2 flex-wrap">
                                <Text class="text-xs text-destructive">
                                  {res().message
                                    ? `${t("settings.ai.providers.testFailed")} · ${res().message}`
                                    : t("settings.ai.providers.testFailed")}
                                </Text>
                                <ToneButton
                                  variant="ghost"
                                  size="sm"
                                  label={st("providers.copyRedactedDiag")}
                                  testID={`ai-provider-copy-diag-${p().id}`}
                                  onPress={() =>
                                    void handleCopyRedactedDiagnostic(p(), res())
                                  }
                                />
                              </View>
                            }
                          >
                            <View class="flex-row items-center gap-2">
                              <Text class="text-xs text-added tabular-nums">
                                {t("settings.ai.providers.testOk", {
                                  ms: formatLatencyMs(res().latency_ms),
                                })}
                              </Text>
                              <Text
                                testID={`ai-provider-ttft-${p().id}`}
                                class="text-xs font-mono text-ink-tertiary tabular-nums"
                              >
                                {st("providers.ttftBadge", {
                                  ms: Math.round(res().latency_ms),
                                })}
                              </Text>
                            </View>
                          </If>
                        )}
                      </If>
                    </View>

                    <View class="flex-row items-center gap-1 shrink-0 flex-wrap justify-end">
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={
                          isTesting()
                            ? t("settings.ai.providers.testing")
                            : t("settings.ai.providers.test")
                        }
                        busy={isTesting()}
                        testID={`ai-provider-test-${p().id}`}
                        onPress={() => void handleTestProvider(p())}
                      />

                      <If when={props.isAdmin() && !p().is_default && p().enabled}>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          label={t("settings.ai.providers.setDefault")}
                          busy={isMutating()}
                          testID={`ai-provider-default-${p().id}`}
                          onPress={() => void handleSetDefault(p())}
                        />
                      </If>

                      <If when={props.isAdmin()}>
                        <ToneSwitch
                          size="sm"
                          checked={p().enabled}
                          disabled={isMutating()}
                          accessibilityLabel={p().name}
                          testID={`ai-provider-toggle-${p().id}`}
                          onChange={(checked) =>
                            void handleToggleEnabled(p(), checked)
                          }
                        />
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          label={st("providers.override")}
                          testID={`ai-provider-override-${p().id}`}
                          onPress={() => props.onOverrideProvider(p())}
                        />
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          label={st("providers.clone")}
                          busy={isMutating()}
                          testID={`ai-provider-clone-${p().id}`}
                          onPress={() => void handleCloneProvider(p())}
                        />
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          label={t("settings.ai.providers.edit")}
                          testID={`ai-provider-edit-${p().id}`}
                          onPress={() => props.onEditProvider(p())}
                        />
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          label={t("settings.ai.providers.delete")}
                          testID={`ai-provider-delete-${p().id}`}
                          onPress={() => deleteTarget.set(p())}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      {/* Section 4: Local Inference Engine Auto-Discovery */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between px-1">
          <Text class="text-xs font-medium text-ink-tertiary">
            {t("settings.ai.discovery.section")}
          </Text>
          <ToneButton
            variant="ghost"
            size="sm"
            label={
              props.scanningDiscovery()
                ? t("settings.ai.discovery.scanning")
                : t("settings.ai.discovery.scan")
            }
            busy={props.scanningDiscovery()}
            testID="ai-discovery-rescan"
            onPress={props.onRescanDiscovery}
          />
        </View>

        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
        >
          <If when={localServers().length === 0}>
            <View class="px-4 py-3">
              <Text class="text-xs text-ink-secondary">
                {t("settings.ai.discovery.empty")}
              </Text>
            </View>
          </If>

          <If when={localServers().length > 0}>
            <Each
              of={localServers()}
              key={(srv) => `${srv.engine}:${srv.base_url}`}
            >
              {(srv, idx) => {
                const online = () => isLocalServerOnline(srv().status);
                const configured = () =>
                  isLocalServerConfigured(
                    srv().base_url,
                    props.providers().map((p) => p.base_url),
                  );
                const previewModels = (): string[] => {
                  const details = srv().model_details;
                  if (Array.isArray(details) && details.length > 0) {
                    return details.slice(0, 4).map(formatLocalModelDetailMeta);
                  }
                  return (srv().models ?? []).slice(0, 4);
                };

                return (
                  <View
                    testID={`ai-local-server-${srv().engine}`}
                    class={`min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-3 ${idx() > 0 ? "border-t border-border" : ""}`}
                  >
                    <View class="flex-1 min-w-0 gap-1">
                      <View class="flex-row items-center flex-wrap gap-2">
                        <Text class="text-sm font-medium text-foreground">
                          {srv().engine}
                        </Text>
                        <ToneBadge
                          label={
                            online()
                              ? t("settings.ai.discovery.online")
                              : t("settings.ai.discovery.offline")
                          }
                          tone={online() ? "success" : "neutral"}
                        />
                        <If when={srv().latency_ms != null}>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {formatLatencyMs(srv().latency_ms)}
                          </Text>
                        </If>
                        <Text class="text-xs font-mono text-ink-tertiary truncate max-w-[240px]">
                          {srv().base_url}
                        </Text>
                      </View>

                      <If
                        when={previewModels().length > 0}
                        else={
                          <If when={online()}>
                            <Text class="text-xs text-ink-tertiary">
                              {t("settings.ai.discovery.noModels")}
                            </Text>
                          </If>
                        }
                      >
                        <View class="flex-row items-center flex-wrap gap-1.5">
                          <Each of={previewModels()} key={(m) => m}>
                            {(label) => (
                              <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                                {label()}
                              </Text>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>

                    <View class="shrink-0">
                      <If
                        when={configured()}
                        else={
                          <If when={online() && props.isAdmin()}>
                            <ToneButton
                              variant="secondary"
                              size="sm"
                              label={
                                importingEngine() === srv().engine
                                  ? t("settings.ai.discovery.importing")
                                  : t("settings.ai.discovery.importAction")
                              }
                              busy={importingEngine() === srv().engine}
                              testID={`ai-local-import-${srv().engine}`}
                              onPress={() => void handleImportLocalServer(srv())}
                            />
                          </If>
                        }
                      >
                        <ToneBadge
                          label={t("settings.ai.discovery.imported")}
                          tone="success"
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </If>
        </View>
      </View>

      {/* Delete Provider Confirmation Dialog */}
      <If when={Boolean(deleteTarget())}>
        <ToneDialog
          open={Boolean(deleteTarget())}
          role="alertdialog"
          title={t("settings.ai.providers.deleteTitle")}
          description={t("settings.ai.providers.deleteDesc", {
            name: deleteTarget()?.name ?? "",
          })}
          onClose={() => {
            if (!deleting()) deleteTarget.set(null);
          }}
          footer={
            <>
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                disabled={deleting()}
                onPress={() => deleteTarget.set(null)}
              />
              <ToneButton
                variant="danger"
                label={t("settings.ai.providers.deleteConfirm")}
                busy={deleting()}
                testID="ai-provider-delete-confirm"
                onPress={() => void handleConfirmDelete()}
              />
            </>
          }
        />
      </If>
    </View>
  );
}
