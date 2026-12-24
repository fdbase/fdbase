import { useCallback, useEffect, useMemo, useState } from "react";

import { ApiError, api } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiSettingsOps, type ProviderTestResult } from "@/lib/api-settings-ops";
import {
  COMPAT_FLAGS_BY_PROTOCOL,
  buildGatewayEndpointPreview,
  extractLocalApiKeyFromPaste,
  resolveGatewayErrorMessage,
  sanitizeCompatFlags,
  shouldCallParsePaste,
} from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import type {
  CatalogEntry,
  DiscoveredModel,
  GatewayAuthMode,
  GatewayProtocol,
  ModelProvider,
} from "@/types";

import {
  type HeaderDraftRow,
  type ModelProbeStatus,
  buildExtraHeadersMutation,
  buildInitialHeaderRows,
  buildModelMatrixItems,
  buildRequestOptionsPayload,
  canUseDraftForProbeOrDiscover,
  computeInitialDiscoveredSelection,
  computeUniquePresetSlug,
  countAdvancedOptions,
  filterDiscoveredCandidates,
  hasUnsavedConnectionChanges,
  isProviderDraftDirty,
  lookupCatalogLogoMeta,
  mergeDiscoveredModels,
  normalizeProto,
  resolveProviderLatencyMs,
  slugifyName,
} from "./gateway-utils";

export interface UseProviderEditorStateParams {
  provider: ModelProvider | null;
  catalogEntry: CatalogEntry | null;
  existingProviders: ModelProvider[];
  catalogMap: Map<string, CatalogEntry>;
  defaultCurrency: string;
  onCreated: (created: ModelProvider) => void;
  onDirtyChange: (dirty: boolean) => void;
  onProvidersChanged: () => Promise<void>;
}

export function useProviderEditorState({
  provider,
  catalogEntry,
  existingProviders,
  catalogMap,
  defaultCurrency,
  onCreated,
  onDirtyChange,
  onProvidersChanged,
}: UseProviderEditorStateParams) {
  const { locale, t } = useI18n();
  const creatingNew = provider === null;
  const activeProvider = provider;

  const [draftPresetSlug] = useState(() =>
    provider ? provider.provider_preset || "custom" : catalogEntry?.slug || "custom",
  );
  const [draftSlug] = useState(() => {
    if (provider) return provider.slug;
    if (!catalogEntry) return "";
    return computeUniquePresetSlug(catalogEntry.slug, existingProviders);
  });
  const [draftName, setDraftName] = useState(() => {
    if (provider) return provider.name || provider.slug;
    if (!catalogEntry) return "";
    return locale === "zh-CN" && catalogEntry.name_zh ? catalogEntry.name_zh : catalogEntry.name;
  });
  const [draftProtocol, setDraftProtocol] = useState<GatewayProtocol>(() =>
    normalizeProto(provider?.protocol ?? catalogEntry?.protocol),
  );
  const [draftAuthMode, setDraftAuthMode] = useState<GatewayAuthMode>(() => {
    if (provider) return provider.auth_mode || (provider.is_local ? "none" : "api_key");
    return catalogEntry?.is_local ? "none" : "api_key";
  });
  const [draftCurrency, setDraftCurrency] = useState(
    () => provider?.pricing_currency || catalogEntry?.pricing_currency || defaultCurrency || "USD",
  );
  const [draftBaseUrl, setDraftBaseUrl] = useState(
    () => provider?.base_url ?? catalogEntry?.base_url ?? "https://api.openai.com/v1",
  );
  const [draftApiKey, setDraftApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [draftIsLocal, setDraftIsLocal] = useState(() =>
    Boolean(provider ? provider.is_local : catalogEntry?.is_local),
  );
  const [draftEnabled, setDraftEnabled] = useState(() =>
    provider ? Boolean(provider.enabled) : true,
  );
  const [draftRewriteProfile] = useState(
    () => provider?.gateway_rewrite_profile || catalogEntry?.gateway_rewrite_profile || "",
  );
  const [draftModels, setDraftModels] = useState<DiscoveredModel[]>(() => {
    if (provider)
      return Array.isArray(provider.discovered_models) ? provider.discovered_models : [];
    return (catalogEntry?.sample_models ?? []).map((id) => ({ id }));
  });
  const initialHeaderKeys = useMemo(
    () =>
      provider
        ? (provider.extra_header_keys ?? Object.keys(provider.extra_headers_masked ?? {}))
        : [],
    [provider],
  );
  const [draftHeaders, setDraftHeaders] = useState<HeaderDraftRow[]>(() =>
    buildInitialHeaderRows(provider),
  );
  const [removedHeaderKeys, setRemovedHeaderKeys] = useState<string[]>([]);
  const [draftTimeoutMs, setDraftTimeoutMs] = useState(() => {
    const reqOpts = (provider?.request_options ?? {}) as Record<string, unknown>;
    return typeof reqOpts.timeout_ms === "number" && reqOpts.timeout_ms > 0
      ? String(reqOpts.timeout_ms)
      : "";
  });
  const [draftMaxRetries, setDraftMaxRetries] = useState(() => {
    const reqOpts = (provider?.request_options ?? {}) as Record<string, unknown>;
    return typeof reqOpts.max_retries === "number" && reqOpts.max_retries >= 0
      ? String(reqOpts.max_retries)
      : "";
  });
  const [draftCompatFlags, setDraftCompatFlags] = useState<Record<string, unknown>>(() =>
    provider ? sanitizeCompatFlags(provider.protocol, provider.compat_flags) : {},
  );

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [manualModelInput, setManualModelInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastFailedAction, setLastFailedAction] = useState<"save" | "discover" | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);

  const [discoverDialogOpen, setDiscoverDialogOpen] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveredCandidates, setDiscoveredCandidates] = useState<DiscoveredModel[]>([]);
  const [discoverFilter, setDiscoverFilter] = useState("");
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Set<string>>(new Set());

  const [modelProbes, setModelProbes] = useState<Record<string, ModelProbeStatus>>({});
  const [batchProbing, setBatchProbing] = useState<{ done: number; total: number } | null>(null);
  const [testingProvider, setTestingProvider] = useState(false);
  const [providerTestResult, setProviderTestResult] = useState<ProviderTestResult | null>(null);

  const isDirty = useMemo(
    () =>
      isProviderDraftDirty(
        {
          draftName,
          draftProtocol,
          draftAuthMode,
          draftCurrency,
          draftBaseUrl,
          draftApiKey,
          clearApiKey,
          draftIsLocal,
          draftEnabled,
          draftTimeoutMs,
          draftMaxRetries,
          draftModels,
          draftCompatFlags,
          draftHeaders,
          removedHeaderKeys,
        },
        activeProvider,
        creatingNew,
        defaultCurrency,
      ),
    [
      activeProvider,
      clearApiKey,
      creatingNew,
      defaultCurrency,
      draftApiKey,
      draftAuthMode,
      draftBaseUrl,
      draftCompatFlags,
      draftCurrency,
      draftEnabled,
      draftHeaders,
      draftIsLocal,
      draftMaxRetries,
      draftModels,
      draftName,
      draftProtocol,
      draftTimeoutMs,
      removedHeaderKeys,
    ],
  );

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const hasUnsavedConnectionEdits = useMemo(
    () =>
      hasUnsavedConnectionChanges(
        { draftBaseUrl, draftProtocol, draftAuthMode, draftIsLocal, draftApiKey, clearApiKey },
        activeProvider,
        creatingNew,
      ),
    [
      activeProvider,
      clearApiKey,
      creatingNew,
      draftApiKey,
      draftAuthMode,
      draftBaseUrl,
      draftIsLocal,
      draftProtocol,
    ],
  );

  const endpointPreview = useMemo(
    () => buildGatewayEndpointPreview(draftProtocol, draftBaseUrl, draftModels[0]?.id),
    [draftProtocol, draftBaseUrl, draftModels],
  );

  const protocolCompatSpecs = useMemo(
    () => COMPAT_FLAGS_BY_PROTOCOL[draftProtocol] ?? [],
    [draftProtocol],
  );

  const advancedCount = useMemo(
    () =>
      countAdvancedOptions({
        draftAuthMode,
        draftIsLocal,
        draftHeaders,
        draftTimeoutMs,
        draftMaxRetries,
        draftCompatFlags,
      }),
    [draftAuthMode, draftCompatFlags, draftHeaders, draftIsLocal, draftMaxRetries, draftTimeoutMs],
  );

  function handleProtocolChange(next: GatewayProtocol) {
    setDraftProtocol(next);
    setDraftCompatFlags((prev) => sanitizeCompatFlags(next, prev));
  }

  async function handleTestProviderConnectivity() {
    if (!activeProvider || testingProvider) return;
    setTestingProvider(true);
    setProviderTestResult(null);
    try {
      const res = await apiSettingsOps.testGatewayProvider(activeProvider.id);
      setProviderTestResult(res);
      await onProvidersChanged();
      if (res.ok) {
        toneToast.success(
          locale === "zh-CN"
            ? `连接测速通过：${res.latency_ms}ms（HTTP ${res.status_code}）`
            : `Connectivity OK: ${res.latency_ms}ms (HTTP ${res.status_code})`,
        );
      } else {
        toneToast.error(
          res.message || (locale === "zh-CN" ? "提供商连通性测速失败" : "Provider test failed"),
        );
      }
    } catch (err) {
      const msg = resolveGatewayErrorMessage(
        err,
        t as (k: string) => string,
        t("gateway.err.PROBE_FAILED"),
      );
      setProviderTestResult({
        ok: false,
        latency_ms: 0,
        status_code: 0,
        models_sample: [],
        message: msg,
      });
    } finally {
      setTestingProvider(false);
    }
  }

  async function handleSmartPasteKey(raw: string) {
    if (!shouldCallParsePaste(raw)) return;
    try {
      const parsed = await api.parseGatewayPaste(raw);
      const isDefaultTemplateUrl =
        creatingNew && !catalogEntry && draftBaseUrl.trim() === "https://api.openai.com/v1";
      if (parsed.base_url && (!draftBaseUrl.trim() || isDefaultTemplateUrl)) {
        setDraftBaseUrl(parsed.base_url);
      }
      if (parsed.protocol) handleProtocolChange(normalizeProto(parsed.protocol));
      if (parsed.model && !draftModels.some((m) => m.id === parsed.model)) {
        setDraftModels((prev) => [{ id: parsed.model as string }, ...prev]);
      }
      if (parsed.format !== "api_key" && parsed.format !== "key_pool") {
        const extracted = extractLocalApiKeyFromPaste(raw, parsed.format);
        if (extracted) setDraftApiKey(extracted);
      }
    } catch {
      // ignore non-structured paste
    }
  }

  async function handleSave() {
    if (saving) return;
    const name = draftName.trim();
    const baseUrl = draftBaseUrl.trim();
    if (!name || !baseUrl) {
      setSaveError(t("settings.providers.requiredError"));
      return;
    }

    setSaving(true);
    setSaveError(null);
    setLastFailedAction(null);
    setConflictDetected(false);

    const sanitizedCompat = sanitizeCompatFlags(draftProtocol, draftCompatFlags);
    const reqOpts = buildRequestOptionsPayload(draftTimeoutMs, draftMaxRetries);
    const headersMutation = buildExtraHeadersMutation(
      draftHeaders,
      initialHeaderKeys,
      removedHeaderKeys,
      creatingNew,
    );

    try {
      if (creatingNew || !activeProvider) {
        const slug = draftSlug.trim() || slugifyName(name);
        const created = await api.createGatewayProvider({
          slug,
          name,
          provider_preset: draftPresetSlug,
          protocol: draftProtocol,
          auth_mode: draftAuthMode,
          pricing_currency: draftCurrency,
          base_url: baseUrl,
          ...(draftApiKey.trim() ? { api_key: draftApiKey.trim() } : {}),
          ...(headersMutation.extra_headers
            ? { extra_headers: headersMutation.extra_headers }
            : {}),
          is_local: draftIsLocal,
          ...(draftRewriteProfile ? { gateway_rewrite_profile: draftRewriteProfile } : {}),
          compat_flags: sanitizedCompat,
          request_options: reqOpts,
          discovered_models: draftModels,
          enabled: draftEnabled,
        });
        onCreated(created);
        toneToast.success(
          t("settings.providers.addedToast", { name: created.name || created.slug }),
        );
        await onProvidersChanged();
      } else {
        const updated = await api.updateGatewayProvider(activeProvider.id, {
          name,
          protocol: draftProtocol,
          auth_mode: draftAuthMode,
          pricing_currency: draftCurrency,
          base_url: baseUrl,
          ...(clearApiKey
            ? { api_key: "" }
            : draftApiKey.trim()
              ? { api_key: draftApiKey.trim() }
              : {}),
          ...headersMutation,
          is_local: draftIsLocal,
          gateway_rewrite_profile: draftRewriteProfile,
          compat_flags: sanitizedCompat,
          request_options: reqOpts,
          discovered_models: draftModels,
          expected_revision: activeProvider.revision,
          enabled: draftEnabled,
        });
        setRemovedHeaderKeys([]);
        onDirtyChange(false);
        toneToast.success(t("fabric.gw.savedToast", { name: updated.name || updated.slug }));
        await onProvidersChanged();
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "SETTINGS_CONFLICT") {
        setConflictDetected(true);
      } else {
        setLastFailedAction("save");
      }
      setSaveError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.saveFailed")),
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleOpenDiscover() {
    if (discovering) return;
    setDiscovering(true);
    setSaveError(null);
    setLastFailedAction(null);
    try {
      const canUseDraft = canUseDraftForProbeOrDiscover({
        creatingNew,
        hasActiveProvider: Boolean(activeProvider),
        hasUnsavedConnectionEdits,
        draftAuthMode,
        draftApiKey,
        clearApiKey,
      });
      const res =
        !canUseDraft && activeProvider
          ? await api.discoverGatewayProvider(activeProvider.id, { persist: false })
          : await api.discoverGatewayDraft({
              preset_slug: draftPresetSlug === "custom" ? undefined : draftPresetSlug,
              protocol: draftProtocol,
              base_url: draftBaseUrl.trim(),
              api_key: draftAuthMode === "none" ? undefined : draftApiKey.trim() || undefined,
              auth_mode: draftAuthMode,
              is_local: draftIsLocal,
            });
      setDiscoveredCandidates(res.models);
      setSelectedCandidateIds(computeInitialDiscoveredSelection(res.models, draftModels));
      setDiscoverFilter("");
      setDiscoverDialogOpen(true);
    } catch (err) {
      setLastFailedAction("discover");
      setSaveError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("gateway.err.DISCOVER_HTTP")),
      );
    } finally {
      setDiscovering(false);
    }
  }

  function handleApplyDiscoveredSelection() {
    setDraftModels(mergeDiscoveredModels(draftModels, discoveredCandidates, selectedCandidateIds));
    setDiscoverDialogOpen(false);
  }

  function handleAddManualModel() {
    const id = manualModelInput.trim();
    if (!id) return;
    if (!draftModels.some((m) => m.id === id)) {
      setDraftModels((prev) => [{ id }, ...prev]);
    }
    setManualModelInput("");
  }

  const probeSingleModel = useCallback(
    async (modelId: string) => {
      setModelProbes((prev) => ({ ...prev, [modelId]: { status: "testing" } }));
      try {
        const canUseDraft = canUseDraftForProbeOrDiscover({
          creatingNew,
          hasActiveProvider: Boolean(activeProvider),
          hasUnsavedConnectionEdits,
          draftAuthMode,
          draftApiKey,
          clearApiKey,
        });
        const res =
          !canUseDraft && activeProvider
            ? await api.probeGatewayProvider(activeProvider.id, modelId)
            : await api.probeGatewayDraft({
                protocol: draftProtocol,
                base_url: draftBaseUrl.trim(),
                api_key: draftAuthMode === "none" ? undefined : draftApiKey.trim() || undefined,
                auth_mode: draftAuthMode,
                model: modelId,
                is_local: draftIsLocal,
              });
        if (res.ok) {
          setModelProbes((prev) => ({
            ...prev,
            [modelId]: { status: "ok", latencyMs: res.latency_ms },
          }));
        } else {
          const msg = resolveGatewayErrorMessage(
            res.error_code || res.message,
            t as (k: string) => string,
            t("gateway.err.PROBE_FAILED"),
          );
          setModelProbes((prev) => ({ ...prev, [modelId]: { status: "error", message: msg } }));
        }
      } catch (err) {
        const msg = resolveGatewayErrorMessage(
          err,
          t as (k: string) => string,
          t("gateway.err.PROBE_FAILED"),
        );
        setModelProbes((prev) => ({ ...prev, [modelId]: { status: "error", message: msg } }));
      }
    },
    [
      activeProvider,
      clearApiKey,
      creatingNew,
      draftApiKey,
      draftAuthMode,
      draftBaseUrl,
      draftIsLocal,
      draftProtocol,
      hasUnsavedConnectionEdits,
      t,
    ],
  );

  async function handleTestAllModels() {
    if (batchProbing || draftModels.length === 0) return;
    const queue = draftModels.map((m) => m.id);
    const total = queue.length;
    let done = 0;
    let cursor = 0;
    setBatchProbing({ done: 0, total });

    const workers = Array.from({ length: Math.min(3, total) }, async () => {
      while (cursor < queue.length) {
        const idx = cursor++;
        const modelId = queue[idx];
        await probeSingleModel(modelId);
        done += 1;
        setBatchProbing({ done, total });
      }
    });

    await Promise.all(workers);
    setBatchProbing(null);
    if (activeProvider && !creatingNew) {
      await onProvidersChanged();
    }
  }

  function handleKeepReachableOnly() {
    const reachable = draftModels.filter((m) => modelProbes[m.id]?.status === "ok");
    if (reachable.length === 0) return;
    setDraftModels(reachable);
    toneToast.success(t("fabric.gw.keepReachableToast", { count: reachable.length }));
  }

  const reachableCount = useMemo(
    () => draftModels.filter((m) => modelProbes[m.id]?.status === "ok").length,
    [draftModels, modelProbes],
  );

  const filteredCandidates = useMemo(
    () => filterDiscoveredCandidates(discoveredCandidates, discoverFilter),
    [discoverFilter, discoveredCandidates],
  );

  const activeLogoMeta = activeProvider
    ? lookupCatalogLogoMeta(activeProvider, catalogMap)
    : (catalogEntry ?? catalogMap.get(draftPresetSlug));

  const providerLatencyMs = resolveProviderLatencyMs(activeProvider);

  const matrixModels = useMemo(
    () => buildModelMatrixItems(draftModels, modelProbes, activeProvider),
    [activeProvider, draftModels, modelProbes],
  );

  return {
    creatingNew,
    activeProvider,
    draftSlug,
    draftName,
    setDraftName,
    draftProtocol,
    handleProtocolChange,
    draftAuthMode,
    setDraftAuthMode,
    draftCurrency,
    setDraftCurrency,
    draftBaseUrl,
    setDraftBaseUrl,
    draftApiKey,
    setDraftApiKey,
    clearApiKey,
    setClearApiKey,
    draftIsLocal,
    setDraftIsLocal,
    draftEnabled,
    setDraftEnabled,
    draftModels,
    setDraftModels,
    initialHeaderKeys,
    draftHeaders,
    setDraftHeaders,
    setRemovedHeaderKeys,
    draftTimeoutMs,
    setDraftTimeoutMs,
    draftMaxRetries,
    setDraftMaxRetries,
    draftCompatFlags,
    setDraftCompatFlags,
    showAdvanced,
    setShowAdvanced,
    manualModelInput,
    setManualModelInput,
    saving,
    saveError,
    setSaveError,
    lastFailedAction,
    setLastFailedAction,
    conflictDetected,
    discoverDialogOpen,
    setDiscoverDialogOpen,
    discovering,
    discoverFilter,
    setDiscoverFilter,
    selectedCandidateIds,
    setSelectedCandidateIds,
    modelProbes,
    batchProbing,
    testingProvider,
    providerTestResult,
    isDirty,
    endpointPreview,
    protocolCompatSpecs,
    advancedCount,
    reachableCount,
    filteredCandidates,
    activeLogoMeta,
    providerLatencyMs,
    matrixModels,
    handleTestProviderConnectivity,
    handleSmartPasteKey,
    handleSave,
    handleOpenDiscover,
    handleApplyDiscoveredSelection,
    handleAddManualModel,
    probeSingleModel,
    handleTestAllModels,
    handleKeepReachableOnly,
  };
}
