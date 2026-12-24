import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Filter,
  Mic,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import {
  ModelMatrixStrip,
  ProbePulseIndicator,
} from "@/components/fabric-visuals/GatewayTelemetryVisual";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import type { ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { useOpsT } from "@/lib/api-ops";
import { apiSettingsOps, type MeetingASRTestResult } from "@/lib/api-settings-ops";
import { FALLBACK_GATEWAY_PRESETS, resolveGatewayErrorMessage } from "@/lib/gateway-presets";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { CatalogEntry, MeetingASRStatus, ModelProvider } from "@/types";

import { resolveAsrUnconfiguredHint } from "./meetings/meeting-utils";
import { ProviderLogo } from "./ProviderLogo";
import { GatewayAdvancedSection } from "./settings/gateway/GatewayAdvancedSection";
import { GatewayCoreForm } from "./settings/gateway/GatewayCoreForm";
import { GatewayDialogs } from "./settings/gateway/GatewayDialogs";
import { GatewayDiscoverDialog } from "./settings/gateway/GatewayDiscoverDialog";
import { GatewayEditorAlerts } from "./settings/gateway/GatewayEditorAlerts";
import { GatewayProviderList } from "./settings/gateway/GatewayProviderList";
import { filterGatewayProviders, sortGatewayProviders } from "./settings/gateway/gateway-utils";
import { useProviderEditorState } from "./settings/gateway/useProviderEditorState";

export interface SettingsIntelligenceGatewayProps {
  providers: ModelProvider[];
  defaultCurrency: string;
  onProvidersChanged: () => Promise<void>;
  onNavigateRouting?: () => void;
}

export function SettingsIntelligenceGateway({
  providers,
  defaultCurrency,
  onProvidersChanged,
  onNavigateRouting,
}: SettingsIntelligenceGatewayProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  const [asrStatus, setAsrStatus] = useState<MeetingASRStatus | null>(null);
  const [testingAsr, setTestingAsr] = useState(false);
  const [asrTestResult, setAsrTestResult] = useState<MeetingASRTestResult | null>(null);
  const [probingAllProviders, setProbingAllProviders] = useState<{
    done: number;
    total: number;
  } | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getMeetingASRStatus()
      .then((res) => {
        if (active) setAsrStatus(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [providers.length]);

  async function handleTestAsr() {
    if (testingAsr) return;
    setTestingAsr(true);
    try {
      const res = await apiSettingsOps.testMeetingASR();
      setAsrTestResult(res);
      if (res.ok) {
        toneToast.success(
          t("settings.asr.probePassedToast", {
            latency: res.latency_ms,
            provider: res.model || res.source || "ASR",
          }),
        );
      } else {
        toneToast.error(
          resolveAsrUnconfiguredHint(
            res.error || res.hint,
            isZh,
            t("settings.asr.probeFailedToast"),
          ),
        );
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.asr.probeFailedToast").message);
    } finally {
      setTestingAsr(false);
    }
  }

  async function handleProbeAllProviders() {
    const enabled = providers.filter((p) => p.enabled);
    if (probingAllProviders || enabled.length === 0) return;
    const total = enabled.length;
    let done = 0;
    let okCount = 0;
    let cursor = 0;
    setProbingAllProviders({ done: 0, total });
    const workers = Array.from({ length: Math.min(3, total) }, async () => {
      while (cursor < enabled.length) {
        const idx = cursor++;
        try {
          const r = await apiSettingsOps.testGatewayProvider(enabled[idx].id);
          if (r.ok) okCount += 1;
        } catch {
          // Recorded via provider health refresh
        }
        done += 1;
        setProbingAllProviders({ done, total });
      }
    });
    await Promise.all(workers);
    setProbingAllProviders(null);
    await onProvidersChanged();
    toneToast.info(
      isZh
        ? `模型网关巡检完成：${okCount}/${total} 个提供商连通正常`
        : `Gateway check complete: ${okCount}/${total} providers healthy`,
    );
  }

  const [catalogMap, setCatalogMap] = useState<Map<string, CatalogEntry>>(() => {
    const map = new Map<string, CatalogEntry>();
    for (const p of FALLBACK_GATEWAY_PRESETS) {
      map.set(p.slug, p as CatalogEntry);
    }
    return map;
  });

  useEffect(() => {
    let active = true;
    api
      .searchGatewayCatalog({ limit: 500 })
      .then((res) => {
        if (!active || res.items.length === 0) return;
        const map = new Map<string, CatalogEntry>();
        for (const item of res.items) {
          map.set(item.slug, item);
        }
        setCatalogMap(map);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const sortedProviders = useMemo(() => sortGatewayProviders(providers), [providers]);
  const [providerFilter, setProviderFilter] = useState("");
  const visibleProviders = useMemo(
    () => filterGatewayProviders(sortedProviders, providerFilter),
    [providerFilter, sortedProviders],
  );

  const [selectedId, setSelectedId] = useState<string | null>(() => sortedProviders[0]?.id ?? null);
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [newDraft, setNewDraft] = useState<{
    nonce: number;
    entry: CatalogEntry | null;
  } | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);

  const [pendingDelete, setPendingDelete] = useState<ModelProvider | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [pendingSwitchAction, setPendingSwitchAction] = useState<(() => void) | null>(null);

  function requestGuardedAction(action: () => void) {
    if (editorDirty) {
      setPendingSwitchAction(() => action);
      return;
    }
    action();
  }

  const effectiveSelectedId = useMemo(() => {
    if (newDraft !== null) return null;
    if (selectedId && sortedProviders.some((p) => p.id === selectedId)) return selectedId;
    return sortedProviders[0]?.id ?? null;
  }, [newDraft, selectedId, sortedProviders]);

  const activeProvider = useMemo(
    () =>
      effectiveSelectedId ? (providers.find((p) => p.id === effectiveSelectedId) ?? null) : null,
    [effectiveSelectedId, providers],
  );

  async function handleConfirmDelete() {
    if (!pendingDelete || deleting) return;
    const target = pendingDelete;
    setDeleting(true);
    try {
      await api.deleteGatewayProvider(target.id);
      setPendingDelete(null);
      toneToast.success(t("settings.providers.deletedToast", { name: target.name || target.slug }));
      if (selectedId === target.id) setSelectedId(null);
      setMobileView("list");
      await onProvidersChanged();
    } catch (err) {
      toneToast.error(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.deleteFailed")),
      );
    } finally {
      setDeleting(false);
    }
  }

  const editorKey = newDraft
    ? `new-${newDraft.nonce}`
    : activeProvider
      ? `${activeProvider.id}-${activeProvider.revision ?? 0}`
      : "empty";

  return (
    <div className="min-w-0 space-y-4">
      {sortedProviders.length === 0 && newDraft === null ? (
        <ToneEmptyState
          illustration="empty"
          title={t("settings.providers.empty")}
          description={t("fabric.gw.empty")}
          action={
            <ToneButton variant="primary" size="sm" onClick={() => setCatalogOpen(true)}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("fabric.gw.addProvider")}
            </ToneButton>
          }
        />
      ) : (
        <div className="grid min-w-0 gap-4 lg:grid-cols-12 lg:items-start">
          <GatewayProviderList
            sortedProviders={sortedProviders}
            visibleProviders={visibleProviders}
            providerFilter={providerFilter}
            onProviderFilterChange={setProviderFilter}
            effectiveSelectedId={effectiveSelectedId}
            hasNewDraft={newDraft !== null}
            mobileView={mobileView}
            catalogMap={catalogMap}
            probingAllProviders={probingAllProviders}
            onSelectProvider={(providerId, alreadySelected) => {
              if (alreadySelected) {
                setMobileView("detail");
                return;
              }
              requestGuardedAction(() => {
                setNewDraft(null);
                setSelectedId(providerId);
                setMobileView("detail");
              });
            }}
            onProbeAllProviders={() => void handleProbeAllProviders()}
            onAddProvider={() => requestGuardedAction(() => setCatalogOpen(true))}
          />

          {/* Right Detail Editor */}
          <ToneCard
            className={toneCn(
              "min-w-0 p-4 sm:p-5 lg:col-span-8 lg:block",
              mobileView === "list" && newDraft === null ? "hidden" : "block",
            )}
          >
            {sortedProviders.length > 0 && (
              <div className="mb-4 flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2.5 lg:hidden">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  className="-ml-2 min-h-[44px] px-2"
                  onClick={() =>
                    requestGuardedAction(() => {
                      setNewDraft(null);
                      setMobileView("list");
                    })
                  }
                >
                  <ArrowLeft
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {isZh ? "返回供应商列表" : "Back to providers"}
                </ToneButton>
              </div>
            )}
            {!activeProvider && newDraft === null ? (
              <div className="py-12 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {t("fabric.gw.selectHint")}
              </div>
            ) : (
              <ToneTransitionPanel activeKey={editorKey}>
                <ProviderDetailEditor
                  key={editorKey}
                  provider={newDraft ? null : activeProvider}
                  catalogEntry={newDraft?.entry ?? null}
                  existingProviders={providers}
                  catalogMap={catalogMap}
                  defaultCurrency={defaultCurrency}
                  onCreated={(created) => {
                    setEditorDirty(false);
                    setNewDraft(null);
                    setSelectedId(created.id);
                  }}
                  onDirtyChange={setEditorDirty}
                  onProvidersChanged={onProvidersChanged}
                  onRequestDelete={(p) => setPendingDelete(p)}
                />
              </ToneTransitionPanel>
            )}
          </ToneCard>
        </div>
      )}

      {/* Voice ASR Endpoint Diagnostics & Live Probe */}
      <ToneCard className="min-w-0 space-y-3 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-2.5">
            <Mic
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                  {t("settings.asr.title")}
                </span>
                <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  <ToneStatusIcon tone={asrStatus?.configured ? "success" : "neutral"} size={13} />
                  <span>
                    {asrStatus?.configured
                      ? t("settings.asr.statusConfigured")
                      : t("settings.asr.statusUnconfigured")}
                  </span>
                </span>
                {asrStatus?.model && (
                  <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {asrStatus.model}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {asrStatus?.configured
                  ? t("settings.asr.activeBackend", {
                      provider: asrStatus.provider_name || asrStatus.source || "ASR",
                    })
                  : resolveAsrUnconfiguredHint(
                      asrStatus?.hint,
                      isZh,
                      t("settings.asr.unconfiguredHint"),
                    )}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {onNavigateRouting && (
              <ToneButton variant="ghost" size="xs" onClick={onNavigateRouting}>
                {t("settings.asr.configureSlot")}
                <ArrowUpRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            )}
            <ToneButton
              variant="secondary"
              size="xs"
              loading={testingAsr}
              onClick={() => void handleTestAsr()}
            >
              <Activity
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("settings.asr.testEndpoint")}
            </ToneButton>
          </div>
        </div>

        {asrTestResult && (
          <ToneCallout
            tone={asrTestResult.ok ? "success" : "warning"}
            title={null}
            locale={toneLocale}
          >
            {asrTestResult.ok
              ? t("settings.asr.probeSucceeded", {
                  latency: asrTestResult.latency_ms,
                  provider: `${asrTestResult.provider_name || asrTestResult.source}${asrTestResult.model ? ` (${asrTestResult.model})` : ""}`,
                })
              : resolveAsrUnconfiguredHint(
                  asrTestResult.error || asrTestResult.hint,
                  isZh,
                  t("settings.asr.unreachable"),
                )}
          </ToneCallout>
        )}
      </ToneCard>

      <GatewayDialogs
        catalogOpen={catalogOpen}
        onCloseCatalog={() => setCatalogOpen(false)}
        onSelectCatalogEntry={(entry) => {
          setEditorDirty(false);
          setNewDraft({ nonce: Date.now(), entry });
          setMobileView("detail");
        }}
        onSelectCustomProvider={() => {
          setEditorDirty(false);
          setNewDraft({ nonce: Date.now(), entry: null });
          setMobileView("detail");
        }}
        pendingSwitchOpen={pendingSwitchAction !== null}
        onCloseSwitchConfirm={() => setPendingSwitchAction(null)}
        onConfirmSwitch={() => {
          const action = pendingSwitchAction;
          setPendingSwitchAction(null);
          setEditorDirty(false);
          action?.();
        }}
        pendingDelete={pendingDelete}
        deleting={deleting}
        onCloseDelete={() => {
          if (!deleting) setPendingDelete(null);
        }}
        onConfirmDelete={() => void handleConfirmDelete()}
      />
    </div>
  );
}

interface ProviderDetailEditorProps {
  provider: ModelProvider | null;
  catalogEntry: CatalogEntry | null;
  existingProviders: ModelProvider[];
  catalogMap: Map<string, CatalogEntry>;
  defaultCurrency: string;
  onCreated: (created: ModelProvider) => void;
  onDirtyChange: (dirty: boolean) => void;
  onProvidersChanged: () => Promise<void>;
  onRequestDelete: (provider: ModelProvider) => void;
}

function ProviderDetailEditor(props: ProviderDetailEditorProps) {
  const { locale, toneLocale, t } = useI18n();
  const tOps = useOpsT();
  const state = useProviderEditorState(props);

  const authModeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "api_key", label: t("fabric.gw.authMode.api_key") },
      { value: "none", label: t("fabric.gw.authMode.none") },
    ],
    [t],
  );

  function handleCoreInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void state.handleSave();
    }
  }

  return (
    <div className="space-y-5">
      {/* Editor Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <ProviderLogo
            providerKey={
              state.activeProvider?.provider_preset || state.draftSlug || state.draftName
            }
            name={state.draftName || state.draftSlug || "Provider"}
            iconPath={state.activeLogoMeta?.icon_path}
            iconTone={state.activeLogoMeta?.icon_tone}
            iconFrame={state.activeLogoMeta?.icon_frame}
            size={24}
            variant="duotone"
          />
          <h2 className="min-w-0 truncate text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
            {state.draftName || t("fabric.catalog.custom")}
          </h2>
          {state.isDirty && (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-warning)]">
              <ToneStatusIcon tone="warning" size={13} />
              {tOps("ops.settings.providers.unsavedBadge")}
            </span>
          )}
          {state.activeProvider?.health_status === "unhealthy" ? (
            <ProbePulseIndicator status="error" className="shrink-0" />
          ) : state.providerLatencyMs !== null ? (
            <ProbePulseIndicator
              status="ok"
              latencyMs={state.providerLatencyMs}
              className="shrink-0"
            />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {state.activeProvider && !state.creatingNew && (
            <ToneButton
              variant="secondary"
              size="sm"
              loading={state.testingProvider}
              onClick={() => void state.handleTestProviderConnectivity()}
            >
              <Activity
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {locale === "zh-CN" ? "测速 / 测通" : "Test"}
            </ToneButton>
          )}
          <ToneStatefulButton
            variant="primary"
            size="sm"
            locale={toneLocale}
            status={state.saving ? "loading" : "idle"}
            idleIcon={
              <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            idleLabel={t("common.save")}
            loadingLabel={t("common.save")}
            onClick={() => void state.handleSave()}
          />
          {state.activeProvider && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={`${t("common.delete")} ${state.activeProvider.name || state.activeProvider.slug}`}
              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
              onClick={() => props.onRequestDelete(state.activeProvider!)}
            >
              <Trash2 className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      </div>

      <GatewayEditorAlerts
        activeProvider={state.activeProvider}
        providerTestResult={state.providerTestResult}
        saveError={state.saveError}
        conflictDetected={state.conflictDetected}
        lastFailedAction={state.lastFailedAction}
        onDismissSaveError={() => {
          state.setSaveError(null);
          state.setLastFailedAction(null);
        }}
        onReloadProviders={() => void props.onProvidersChanged()}
        onRetryFailedAction={() =>
          void (state.lastFailedAction === "discover"
            ? state.handleOpenDiscover()
            : state.handleSave())
        }
      />

      <GatewayCoreForm
        activeProvider={state.activeProvider}
        draftName={state.draftName}
        draftProtocol={state.draftProtocol}
        draftCurrency={state.draftCurrency}
        draftBaseUrl={state.draftBaseUrl}
        draftAuthMode={state.draftAuthMode}
        draftApiKey={state.draftApiKey}
        clearApiKey={state.clearApiKey}
        draftEnabled={state.draftEnabled}
        draftIsLocal={state.draftIsLocal}
        endpointPreview={state.endpointPreview}
        onNameChange={state.setDraftName}
        onProtocolChange={state.handleProtocolChange}
        onCurrencyChange={state.setDraftCurrency}
        onBaseUrlChange={state.setDraftBaseUrl}
        onApiKeyChange={(val) => {
          state.setDraftApiKey(val);
          if (state.clearApiKey && val) state.setClearApiKey(false);
        }}
        onClearApiKey={() => {
          state.setClearApiKey(true);
          state.setDraftApiKey("");
        }}
        onSmartPaste={(raw) => void state.handleSmartPasteKey(raw)}
        onEnabledChange={state.setDraftEnabled}
        onIsLocalChange={(checked) => {
          state.setDraftIsLocal(checked);
          if (checked && !state.draftApiKey && !state.activeProvider?.has_api_key) {
            state.setDraftAuthMode("none");
          }
        }}
        onCoreInputKeyDown={handleCoreInputKeyDown}
      />

      <ToneSeparator />

      {/* Models Section: Discover, Add, Per-Row Probe, Test All (Concurrency 3), Keep Reachable */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
              {t("fabric.gw.modelsTitle")}
            </h3>
            <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {state.draftModels.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <ToneButton
              variant="secondary"
              size="xs"
              loading={state.discovering}
              onClick={() => void state.handleOpenDiscover()}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("fabric.gw.fetchModels")}
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="xs"
              className="tone-tabular"
              disabled={state.draftModels.length === 0}
              loading={state.batchProbing !== null}
              onClick={() => void state.handleTestAllModels()}
            >
              <Radio className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {state.batchProbing
                ? t("fabric.gw.testingAll", {
                    done: state.batchProbing.done,
                    total: state.batchProbing.total,
                  })
                : t("fabric.gw.testAll")}
            </ToneButton>
            {state.reachableCount > 0 && state.reachableCount < state.draftModels.length && (
              <ToneButton variant="ghost" size="xs" onClick={state.handleKeepReachableOnly}>
                <Filter
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("fabric.gw.keepReachable")}
              </ToneButton>
            )}
          </div>
        </div>

        {(state.matrixModels.length > 1 ||
          state.matrixModels.some((m) => m.status !== "idle" || m.latencyMs != null)) && (
          <div className="flex min-w-0 max-w-full items-center overflow-x-auto pb-0.5">
            <ModelMatrixStrip models={state.matrixModels} />
          </div>
        )}

        {/* Manual Add Model Row */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <ToneInput
              size="sm"
              value={state.manualModelInput}
              onChange={(e) => state.setManualModelInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  state.handleAddManualModel();
                }
              }}
              placeholder={t("fabric.gw.addModelPlaceholder")}
              aria-label={t("fabric.gw.addModelPlaceholder")}
              className="font-mono"
            />
          </div>
          <ToneButton
            variant="secondary"
            size="sm"
            className="w-full shrink-0 sm:w-auto"
            disabled={!state.manualModelInput.trim()}
            onClick={state.handleAddManualModel}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("common.add")}
          </ToneButton>
        </div>

        {state.draftModels.length > 0 && (
          <div className="tone-scrollbar max-h-64 divide-y divide-[var(--tone-border-subtle)] overflow-y-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]">
            {state.draftModels.map((model) => {
              const probe = state.modelProbes[model.id];
              return (
                <div key={model.id} className="space-y-1 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                        {model.id}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {probe?.status === "testing" && <ProbePulseIndicator status="probing" />}
                      {probe?.status === "ok" && (
                        <ProbePulseIndicator status="ok" latencyMs={probe.latencyMs} />
                      )}
                      {probe?.status === "error" && <ProbePulseIndicator status="error" />}
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        disabled={probe?.status === "testing"}
                        onClick={() => void state.probeSingleModel(model.id)}
                      >
                        {probe?.status === "error"
                          ? toneLocale === "zh"
                            ? "重试"
                            : "Retry"
                          : t("fabric.gw.testModel")}
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        className="tone-touch-target"
                        aria-label={`${toneLocale === "zh" ? "移出" : "Remove"} ${model.id}`}
                        onClick={() =>
                          state.setDraftModels((prev) => prev.filter((m) => m.id !== model.id))
                        }
                      >
                        <X
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                  </div>
                  {probe?.status === "error" && probe.message && (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-danger-ink)]">
                      {probe.message}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ToneSeparator />

      <GatewayAdvancedSection
        open={state.showAdvanced}
        onOpenChange={state.setShowAdvanced}
        advancedCount={state.advancedCount}
        draftProtocol={state.draftProtocol}
        draftAuthMode={state.draftAuthMode}
        authModeOptions={authModeOptions}
        initialHeaderKeys={state.initialHeaderKeys}
        draftHeaders={state.draftHeaders}
        draftTimeoutMs={state.draftTimeoutMs}
        draftMaxRetries={state.draftMaxRetries}
        protocolCompatSpecs={state.protocolCompatSpecs}
        draftCompatFlags={state.draftCompatFlags}
        onAuthModeChange={state.setDraftAuthMode}
        onAddHeader={() =>
          state.setDraftHeaders((prev) => [
            ...prev,
            { id: `h-${Date.now()}`, key: "", value: "", masked: false },
          ])
        }
        onUpdateHeader={(id, field, value) =>
          state.setDraftHeaders((prev) =>
            prev.map((r) => (r.id === id ? { ...r, [field]: value, masked: false } : r)),
          )
        }
        onRemoveHeader={(row) => {
          if (row.key.trim() && state.initialHeaderKeys.includes(row.key.trim())) {
            state.setRemovedHeaderKeys((prev) =>
              prev.includes(row.key.trim()) ? prev : [...prev, row.key.trim()],
            );
          }
          state.setDraftHeaders((prev) => prev.filter((r) => r.id !== row.id));
        }}
        onTimeoutMsChange={state.setDraftTimeoutMs}
        onMaxRetriesChange={state.setDraftMaxRetries}
        onUpdateCompatFlag={(key, value) =>
          state.setDraftCompatFlags((prev) => {
            const next = { ...prev };
            if (value === undefined) delete next[key];
            else next[key] = value;
            return next;
          })
        }
      />

      <GatewayDiscoverDialog
        open={state.discoverDialogOpen}
        onClose={() => state.setDiscoverDialogOpen(false)}
        discoverFilter={state.discoverFilter}
        onDiscoverFilterChange={state.setDiscoverFilter}
        filteredCandidates={state.filteredCandidates}
        selectedCandidateIds={state.selectedCandidateIds}
        onToggleCandidate={(id, checked) =>
          state.setSelectedCandidateIds((prev) => {
            const next = new Set(prev);
            if (checked) next.add(id);
            else next.delete(id);
            return next;
          })
        }
        onSelectAllFiltered={() =>
          state.setSelectedCandidateIds(new Set(state.filteredCandidates.map((m) => m.id)))
        }
        onClearSelection={() => state.setSelectedCandidateIds(new Set())}
        onApply={state.handleApplyDiscoveredSelection}
      />
    </div>
  );
}
