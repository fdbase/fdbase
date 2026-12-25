import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "@/api";
import {
  FabricLinkPulse,
  type FabricLinkProviderInfo,
} from "@/components/fabric-visuals/FabricLinkPulse";
import { ToneAlert } from "@/components/ui/alert";
import { ToneCheckbox } from "@/components/ui/checkbox";
import type { ToneRadioOption } from "@/components/ui/radio-group";
import type { ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { ToneStepper, type ToneStepperStep } from "@/components/ui/stepper";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import type { AppLocale } from "@/lib/brand";
import { getDesktopBridge } from "@/lib/desktop-bridge";
import {
  type CatalogGroupBucket,
  FALLBACK_GATEWAY_PRESETS,
  buildGatewayEndpointPreview,
  extractLocalApiKeyFromPaste,
  groupGatewayPresets,
  resolveCatalogGroup,
  resolveGatewayErrorMessage,
  shouldCallParsePaste,
} from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import {
  detectBrowserTimezone,
  detectPresetSlugFromApiKey,
  inferBaseCurrency,
} from "@/lib/locale-defaults";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  CatalogEntry,
  GatewayPreset,
  GatewayProtocol,
  LocalModelServer,
  OrgMode,
  PasteParseResult,
  RuntimeInfo,
  SetupBootstrapResponse,
} from "@/types";

import { CatalogPickerDialog } from "./CatalogPickerDialog";
import { ProviderLogo } from "./ProviderLogo";
import { SetupBrandSidebar, SetupTopChrome } from "./setup/SetupBrandSidebar";
import { SetupStepAccount } from "./setup/SetupStepAccount";
import { SetupStepModelBody } from "./setup/SetupStepModelBody";
import { useSetupPresets } from "./setup/SetupStepPreset";
import { SetupStepWorkspace } from "./setup/SetupStepWorkspace";
import {
  MIN_PASSWORD_LENGTH,
  type SetupProbeState,
  type SetupStep,
  buildFallbackLocalServerEntry,
  buildSetupBootstrapPayload,
  computeAdvancedOverrideCount,
  isStructuredSetupPaste,
  matchOnlineLocalServer,
  mergeModelChoices,
  normalizeProtocolOption,
  resolveInitialDefaultPreset,
  resolveInitialProviderGroup,
  resolveLinkPulseDiscoveredCount,
  resolveLinkPulseStatus,
  resolveWorkspaceOrgName,
  selectVisibleFeaturedEntries,
  validateAccountStep,
  validateWorkspaceStep,
} from "./setup/setup-utils";
import { useSetupDesktopContext } from "./setup/useSetupDesktopContext";

interface SetupViewProps {
  initialLocale?: AppLocale;
  initialCurrency?: string;
  initialMode?: OrgMode;
  setupTokenRequired?: boolean;
  onCompleted: (result: { demoMode: boolean; response: SetupBootstrapResponse }) => void;
  onAlreadyInitialized: () => void;
}

export function SetupView({
  initialLocale,
  initialCurrency,
  initialMode,
  setupTokenRequired = false,
  onCompleted,
  onAlreadyInitialized,
}: SetupViewProps) {
  const { locale, toneLocale, localeReady, hasExplicitLocale, setLocale, brandName, t } = useI18n();
  const isZh = locale === "zh-CN";

  const [step, setStep] = useState<SetupStep>(1);
  const [maxReachedStep, setMaxReachedStep] = useState<SetupStep>(1);
  const [navDirection, setNavDirection] = useState<1 | -1>(1);
  const {
    inDesktop,
    macDesktop,
    desktopServerLabel,
    desktopReadyHarnesses,
    desktopSelectedFolder,
    handleSwitchServer,
    handlePickDesktopFolder,
  } = useSetupDesktopContext(step);
  const [hasTopChrome, setHasTopChrome] = useState(false);
  const [diagnosticsConsent, setDiagnosticsConsent] = useState(true);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    if (typeof bridge.getAppInfo === "function") {
      bridge
        .getAppInfo()
        .then((info) => {
          if (active && typeof info?.hasTopChrome === "boolean") {
            setHasTopChrome(info.hasTopChrome);
          }
        })
        .catch(() => {});
    }
    const unsub =
      typeof bridge.onTopChromeChange === "function"
        ? bridge.onTopChromeChange((state) => {
            if (active) setHasTopChrome(Boolean(state.hasTopChrome));
          })
        : undefined;
    return () => {
      active = false;
      unsub?.();
    };
  }, []);

  // Step 1: Workspace mode, initial preset & configurable currency/timezone
  const [mode, setMode] = useState<OrgMode>(initialMode ?? "opc");
  const {
    presets: extensionPresets,
    selectedPresetId,
    setSelectedPresetId,
    syncModeDefaultPreset,
    applyAfterBootstrap,
  } = useSetupPresets(initialMode ?? "opc");
  const [orgName, setOrgName] = useState("");
  const [timezone, setTimezone] = useState<string>(detectBrowserTimezone);
  const [baseCurrency, setBaseCurrency] = useState<string>(
    () =>
      initialCurrency?.trim() ||
      inferBaseCurrency(detectBrowserTimezone(), initialLocale ?? locale),
  );

  // Step 2: Admin credentials
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");

  // Step 3: Unified Intelligence Fabric
  const initialGroup = resolveInitialProviderGroup(initialLocale ?? locale);
  const initialDefaultPreset = resolveInitialDefaultPreset(initialGroup, FALLBACK_GATEWAY_PRESETS);

  const [catalogItems, setCatalogItems] = useState<CatalogEntry[]>(
    FALLBACK_GATEWAY_PRESETS as CatalogEntry[],
  );
  const [catalogTotal, setCatalogTotal] = useState<number>(200);
  const [catalogDialogOpen, setCatalogDialogOpen] = useState(false);

  const [providerGroup, setProviderGroup] = useState<CatalogGroupBucket>(initialGroup);
  const [selectedEntry, setSelectedEntry] = useState<CatalogEntry>(initialDefaultPreset);
  const [customMode, setCustomMode] = useState(false);
  const [providerName, setProviderName] = useState(initialDefaultPreset.name);
  const [providerProtocol, setProviderProtocol] = useState<GatewayProtocol>(
    initialDefaultPreset.protocol,
  );
  const [providerBaseUrl, setProviderBaseUrl] = useState(initialDefaultPreset.base_url);
  const [providerApiKey, setProviderApiKey] = useState("");
  const [providerModel, setProviderModel] = useState(initialDefaultPreset.sample_models[0] ?? "");
  const [providerIsLocal, setProviderIsLocal] = useState(initialDefaultPreset.is_local);
  const [providerCurrency, setProviderCurrency] = useState(
    initialDefaultPreset.pricing_currency || "USD",
  );
  const [showAdvancedProvider, setShowAdvancedProvider] = useState(false);

  const [onlineLocalServer, setOnlineLocalServer] = useState<LocalModelServer | null>(null);
  const [readyCliRuntime, setReadyCliRuntime] = useState<RuntimeInfo | null>(null);

  const [pasteMeta, setPasteMeta] = useState<PasteParseResult | null>(null);
  const [detectedProviderName, setDetectedProviderName] = useState<string | null>(null);
  const [parsingPaste, setParsingPaste] = useState(false);
  const parseDebounceRef = useRef<number | null>(null);

  const [discoveredModelIds, setDiscoveredModelIds] = useState<string[]>([]);
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeState, setProbeState] = useState<SetupProbeState>({ status: "idle" });

  const [submitting, setSubmitting] = useState(false);
  const [finishStatus, setFinishStatus] = useState<ToneStatefulButtonStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  const orgNameInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);
  const appliedInitialLocaleRef = useRef(false);

  useEffect(() => {
    if (appliedInitialLocaleRef.current) return;
    appliedInitialLocaleRef.current = true;
    if (initialLocale && !hasExplicitLocale) {
      setLocale(initialLocale, false);
    }
  }, [hasExplicitLocale, initialLocale, setLocale]);

  useEffect(() => {
    let active = true;
    api
      .searchGatewayCatalog({ limit: 80 })
      .then((res) => {
        if (!active || res.items.length === 0) return;
        setCatalogItems(res.items);
        if (res.total > 0) setCatalogTotal(res.total);
        setSelectedEntry((prev) => res.items.find((item) => item.slug === prev.slug) ?? prev);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (step !== 3) return;
    let active = true;
    api
      .listRuntimes()
      .then((res) => {
        if (!active) return;
        setOnlineLocalServer(res.local_models.find((m) => m.status === "online") ?? null);
        setReadyCliRuntime(
          res.items.find((rt) => rt.available && rt.auth_ready && rt.engine !== "pi") ?? null,
        );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [step]);

  useEffect(() => {
    return () => {
      if (parseDebounceRef.current !== null) window.clearTimeout(parseDebounceRef.current);
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (step === 2) passwordInputRef.current?.focus();
      else if (step === 3 && !providerIsLocal) apiKeyInputRef.current?.focus();
    }, 140);
    return () => window.clearTimeout(timer);
  }, [step, providerIsLocal]);

  const goToStep = useCallback(
    (target: SetupStep) => {
      if (target === step) return;
      setError(null);
      setFinishStatus("idle");
      setNavDirection(target > step ? 1 : -1);
      setStep(target);
      setMaxReachedStep((prev) => (target > prev ? target : prev));
    },
    [step],
  );

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || submitting || step === 1 || catalogDialogOpen) return;
      if (isImeComposing(e)) return;
      if (document.querySelector('[role="listbox"], [role="dialog"]')) return;
      goToStep((step - 1) as SetupStep);
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [step, submitting, catalogDialogOpen, goToStep]);

  const groupedCatalog = useMemo(
    () => groupGatewayPresets(catalogItems as GatewayPreset[]),
    [catalogItems],
  );

  const visibleFeatured = useMemo(
    () => selectVisibleFeaturedEntries(groupedCatalog, providerGroup, selectedEntry, customMode),
    [customMode, groupedCatalog, providerGroup, selectedEntry],
  );

  const providerGroupOptions = useMemo<ReadonlyArray<ToneSegmentedOption<CatalogGroupBucket>>>(
    () =>
      isZh
        ? [
            { value: "domestic", label: t("fabric.setup.group.domestic") },
            { value: "global", label: t("fabric.setup.group.global") },
            { value: "gateway", label: t("fabric.setup.group.gateway") },
            { value: "local", label: t("fabric.setup.group.local") },
          ]
        : [
            { value: "global", label: t("fabric.setup.group.global") },
            { value: "domestic", label: t("fabric.setup.group.domestic") },
            { value: "gateway", label: t("fabric.setup.group.gateway") },
            { value: "local", label: t("fabric.setup.group.local") },
          ],
    [isZh, t],
  );

  const stepperSteps = useMemo<ReadonlyArray<ToneStepperStep>>(
    () => [
      { id: "1", label: t("setup.step.workspace"), disabled: submitting },
      {
        id: "2",
        label: t("setup.step.account"),
        disabled: submitting || (2 > step && 2 > maxReachedStep),
      },
      {
        id: "3",
        label: t("setup.step.model"),
        disabled: submitting || (3 > step && 3 > maxReachedStep),
      },
    ],
    [maxReachedStep, step, submitting, t],
  );

  const featuredProviderOptions = useMemo<ReadonlyArray<ToneRadioOption>>(
    () =>
      visibleFeatured.map((entry) => {
        const label = isZh && entry.name_zh ? entry.name_zh : entry.name;
        return {
          value: entry.slug,
          label,
          icon: (
            <ProviderLogo
              name={label}
              providerKey={entry.slug}
              iconPath={entry.icon_path}
              iconTone={entry.icon_tone}
              iconFrame={entry.icon_frame}
              variant="duotone"
              size={20}
            />
          ),
        };
      }),
    [isZh, visibleFeatured],
  );

  const resolvedOrgName = resolveWorkspaceOrgName(orgName, mode, t("setup.defaultWorkspaceName"));
  const endpointPreview = useMemo(
    () => buildGatewayEndpointPreview(providerProtocol, providerBaseUrl, providerModel),
    [providerProtocol, providerBaseUrl, providerModel],
  );
  const advancedOverrideCount = useMemo(
    () =>
      computeAdvancedOverrideCount(customMode, providerProtocol, providerBaseUrl, selectedEntry),
    [customMode, providerProtocol, providerBaseUrl, selectedEntry],
  );

  const modelChoices = useMemo(
    () => mergeModelChoices(discoveredModelIds, selectedEntry.sample_models),
    [discoveredModelIds, selectedEntry],
  );

  function handleLocaleChange(next: AppLocale) {
    setLocale(next, true);
    setBaseCurrency(inferBaseCurrency(timezone, next));
  }

  function applyCatalogEntry(entry: CatalogEntry, keepApiKey = true) {
    setCustomMode(false);
    setSelectedEntry(entry);
    setProviderName(isZh && entry.name_zh ? entry.name_zh : entry.name);
    setProviderProtocol(normalizeProtocolOption(entry.protocol));
    setProviderBaseUrl(entry.base_url);
    setProviderModel(entry.sample_models?.[0] ?? "");
    setProviderIsLocal(Boolean(entry.is_local));
    setProviderCurrency(entry.pricing_currency || "USD");
    setProviderGroup(resolveCatalogGroup(entry));
    setDiscoveredModelIds([]);
    setProbeState({ status: "idle" });
    setError(null);
    if (!keepApiKey) setProviderApiKey("");
  }

  function selectCustomProvider() {
    setCustomMode(true);
    setProviderName(t("fabric.catalog.custom"));
    setProviderProtocol("openai");
    setProviderBaseUrl("https://api.openai.com/v1");
    setProviderModel("");
    setProviderIsLocal(false);
    setProviderCurrency(baseCurrency || "USD");
    setShowAdvancedProvider(true);
    setDiscoveredModelIds([]);
    setProbeState({ status: "idle" });
    setError(null);
  }

  function handleProviderGroupChange(nextGroup: CatalogGroupBucket) {
    setProviderGroup(nextGroup);
    setDetectedProviderName(null);
    setPasteMeta(null);
    const groupList = groupedCatalog[nextGroup];
    if (groupList.length > 0 && !groupList.some((p) => p.slug === selectedEntry.slug)) {
      applyCatalogEntry(groupList[0] as CatalogEntry, true);
    }
  }

  function handleUseLocalServer(server: LocalModelServer) {
    const matched = buildFallbackLocalServerEntry(server, catalogItems);
    applyCatalogEntry(matched, false);
    if (server.base_url) setProviderBaseUrl(server.base_url);
    if (server.models.length > 0) {
      setProviderModel(server.models[0]);
      setDiscoveredModelIds(server.models);
    }
    setProviderIsLocal(true);
    toneToast.success(
      t("fabric.setup.localModelDetected", {
        engine: server.engine,
        count: server.models.length,
      }),
    );
  }

  const runSmartPaste = useCallback(
    async (raw: string) => {
      if (!shouldCallParsePaste(raw)) return;
      setParsingPaste(true);
      try {
        const res = await api.parseGatewayPaste(raw);
        setPasteMeta(res);
        setProbeState({ status: "idle" });
        const matchedCatalog = res.provider_slug
          ? catalogItems.find((item) => item.slug === res.provider_slug)
          : undefined;
        if (matchedCatalog) {
          setCustomMode(false);
          setSelectedEntry(matchedCatalog);
          setProviderName(
            isZh && matchedCatalog.name_zh ? matchedCatalog.name_zh : matchedCatalog.name,
          );
          setProviderGroup(resolveCatalogGroup(matchedCatalog));
          setProviderIsLocal(Boolean(matchedCatalog.is_local));
          setProviderCurrency(res.pricing_currency || matchedCatalog.pricing_currency || "USD");
          if (!res.base_url) setProviderBaseUrl(matchedCatalog.base_url);
          if (!res.protocol) setProviderProtocol(normalizeProtocolOption(matchedCatalog.protocol));
          if (!res.model && matchedCatalog.sample_models[0])
            setProviderModel(matchedCatalog.sample_models[0]);
        } else if (res.provider_name) {
          setProviderName(res.provider_name);
        }
        if (res.protocol) setProviderProtocol(normalizeProtocolOption(res.protocol));
        if (res.base_url) setProviderBaseUrl(res.base_url);
        if (res.model) setProviderModel(res.model);
        if (res.pricing_currency) setProviderCurrency(res.pricing_currency);
        if (res.format !== "api_key" && res.format !== "key_pool") {
          const extracted = extractLocalApiKeyFromPaste(raw, res.format);
          if (extracted) setProviderApiKey(extracted);
        }
        setDetectedProviderName(
          res.provider_name || matchedCatalog?.name || res.provider_slug || null,
        );
      } catch {
        // ignore non-structured input
      } finally {
        setParsingPaste(false);
      }
    },
    [catalogItems, isZh],
  );

  function handleApiKeyChange(rawValue: string) {
    setProviderApiKey(rawValue);
    setProbeState({ status: "idle" });
    if (error) setError(null);
    const detectedSlug = detectPresetSlugFromApiKey(rawValue);
    if (detectedSlug) {
      const match = catalogItems.find((p) => p.slug === detectedSlug);
      if (match && match.slug !== selectedEntry.slug) {
        applyCatalogEntry(match, true);
        setDetectedProviderName(isZh && match.name_zh ? match.name_zh : match.name);
      }
    } else if (!rawValue.trim()) {
      setDetectedProviderName(null);
      setPasteMeta(null);
    }
    if (parseDebounceRef.current !== null) window.clearTimeout(parseDebounceRef.current);
    if (!shouldCallParsePaste(rawValue)) {
      setPasteMeta(null);
      return;
    }
    parseDebounceRef.current = window.setTimeout(() => void runSmartPaste(rawValue), 240);
  }

  function handleApiKeyPaste(e: React.ClipboardEvent<HTMLInputElement>) {
    const pasted = e.clipboardData?.getData("text") ?? "";
    if (!pasted.trim()) return;
    if (isStructuredSetupPaste(pasted)) {
      e.preventDefault();
      const extracted = extractLocalApiKeyFromPaste(pasted);
      setProviderApiKey(extracted ?? pasted.trim());
      setProbeState({ status: "idle" });
      if (error) setError(null);
      void runSmartPaste(pasted);
    }
  }

  async function handleDiscoverModels() {
    if (discoveringModels) return;
    const baseUrl = providerBaseUrl.trim();
    if (!baseUrl) {
      setError(t("gateway.err.INVALID_BASE_URL"));
      return;
    }
    setDiscoveringModels(true);
    setError(null);
    try {
      const res = await api.discoverGatewayDraft({
        preset_slug: customMode ? undefined : selectedEntry.slug,
        protocol: providerProtocol,
        base_url: baseUrl,
        api_key: providerIsLocal ? undefined : providerApiKey.trim() || undefined,
        auth_mode: providerIsLocal ? "none" : "api_key",
        is_local: providerIsLocal,
      });
      const ids = res.models.map((m) => m.id).filter(Boolean);
      setDiscoveredModelIds(ids);
      if (ids.length > 0 && !providerModel.trim()) setProviderModel(ids[0]);
      toneToast.success(t("fabric.setup.modelsLoaded", { count: ids.length }));
    } catch (err) {
      setError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("gateway.err.DISCOVER_HTTP")),
      );
    } finally {
      setDiscoveringModels(false);
    }
  }

  async function handleProbeDraft() {
    if (probing) return;
    const baseUrl = providerBaseUrl.trim();
    const modelId = providerModel.trim() || selectedEntry.sample_models?.[0] || "";
    if (!baseUrl) {
      setProbeState({ status: "error", message: t("gateway.err.INVALID_BASE_URL") });
      return;
    }
    if (!providerIsLocal && !providerApiKey.trim()) {
      setProbeState({ status: "error", message: t("setup.error.providerKeyRequired") });
      apiKeyInputRef.current?.focus();
      return;
    }
    if (!modelId) {
      setProbeState({ status: "error", message: t("gateway.err.INVALID_MODEL") });
      return;
    }
    setProbing(true);
    setError(null);
    setProbeState({ status: "idle" });
    try {
      const res = await api.probeGatewayDraft({
        protocol: providerProtocol,
        base_url: baseUrl,
        api_key: providerIsLocal ? undefined : providerApiKey.trim(),
        auth_mode: providerIsLocal ? "none" : "api_key",
        model: modelId,
        is_local: providerIsLocal,
      });
      if (res.ok) {
        setProbeState({ status: "ok", latencyMs: res.latency_ms });
      } else {
        setProbeState({
          status: "error",
          message: resolveGatewayErrorMessage(
            res.error_code || res.message,
            t as (k: string) => string,
            t("gateway.err.PROBE_FAILED"),
          ),
        });
      }
    } catch (err) {
      setProbeState({
        status: "error",
        message: resolveGatewayErrorMessage(
          err,
          t as (k: string) => string,
          t("gateway.err.PROBE_FAILED"),
        ),
      });
    } finally {
      setProbing(false);
    }
  }

  function validateStep1(): boolean {
    if (validateWorkspaceStep(mode, orgName) === "org_required") {
      setError(t("setup.error.orgRequired"));
      orgNameInputRef.current?.focus();
      return false;
    }
    setError(null);
    return true;
  }

  function validateStep2(): boolean {
    const issue = validateAccountStep(username, password, setupTokenRequired, setupToken);
    if (issue === "username_required") {
      setError(t("setup.error.usernameRequired"));
      return false;
    }
    if (issue === "password_length") {
      setError(t("setup.error.passwordLength"));
      passwordInputRef.current?.focus();
      return false;
    }
    if (issue === "token_required") {
      setError(t("setup.tokenRequired"));
      return false;
    }
    setError(null);
    return true;
  }

  async function handleFinish(skipKey: boolean, useLocalHarness = false) {
    if (!validateStep1()) {
      goToStep(1);
      return;
    }
    if (!validateStep2()) {
      goToStep(2);
      return;
    }
    const omitProvider = skipKey || useLocalHarness;
    if (!omitProvider && !providerIsLocal && !providerApiKey.trim()) {
      setError(t("setup.error.providerKeyRequired"));
      apiKeyInputRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setFinishStatus("loading");
    setError(null);
    try {
      const response = await api.bootstrapSetup(
        buildSetupBootstrapPayload({
          resolvedOrgName,
          mode,
          baseCurrency,
          locale,
          timezone,
          fallbackTimezone: detectBrowserTimezone(),
          username,
          password,
          setupTokenRequired,
          setupToken,
          omitProvider,
          customMode,
          selectedEntry,
          providerName,
          providerProtocol,
          providerCurrency,
          providerBaseUrl,
          providerApiKey,
          providerIsLocal,
          providerModel,
          diagnosticsConsent,
        }),
      );
      if (desktopSelectedFolder) {
        try {
          window.localStorage.setItem("fdbase.desktop.initialWorkDir", desktopSelectedFolder);
        } catch {
          // ignore
        }
      }
      await applyAfterBootstrap(locale, t);
      setFinishStatus("success");
      toneToast.success(t("setup.completedToast"));
      onCompleted({ demoMode: skipKey && !useLocalHarness, response });
    } catch (err) {
      setFinishStatus("error");
      if (err instanceof ApiError && err.status === 410) {
        setError(t("setup.error.alreadyInitialized"));
        onAlreadyInitialized();
        return;
      }
      setError(
        resolveGatewayErrorMessage(
          err,
          t as (k: string) => string,
          t("setup.error.bootstrapFailed"),
        ),
      );
    } finally {
      setSubmitting(false);
    }
  }

  const currentTitle =
    step === 1
      ? t("setup.step1.title")
      : step === 2
        ? t("setup.step2.title")
        : t("fabric.setup.title");
  const activeProviderDisplayName = customMode
    ? providerName || t("fabric.catalog.custom")
    : isZh && selectedEntry.name_zh
      ? selectedEntry.name_zh
      : selectedEntry.name;

  const matchedOnlineLocalServer = useMemo(
    () =>
      matchOnlineLocalServer(
        providerIsLocal,
        onlineLocalServer,
        customMode,
        selectedEntry.slug,
        providerBaseUrl,
      ),
    [customMode, onlineLocalServer, providerBaseUrl, providerIsLocal, selectedEntry.slug],
  );

  const linkPulseStatus = resolveLinkPulseStatus({
    probing,
    discoveringModels,
    parsingPaste,
    probeStatus: probeState.status,
    hasMatchedLocalServer: matchedOnlineLocalServer !== null,
  });

  const linkPulseProvider = useMemo<FabricLinkProviderInfo>(
    () =>
      customMode
        ? { name: activeProviderDisplayName }
        : {
            name: activeProviderDisplayName,
            iconPath: selectedEntry.icon_path,
            iconTone: selectedEntry.icon_tone,
            iconFrame: selectedEntry.icon_frame,
          },
    [activeProviderDisplayName, customMode, selectedEntry],
  );

  const linkPulseDiscoveredCount = resolveLinkPulseDiscoveredCount(
    discoveredModelIds,
    matchedOnlineLocalServer,
  );

  return (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)] lg:grid lg:h-dvh lg:grid-cols-12 lg:overflow-hidden"
    >
      <SetupBrandSidebar
        brandName={brandName}
        step={step}
        stepperSteps={stepperSteps}
        submitting={submitting}
        finishStatus={finishStatus}
        macDesktop={macDesktop}
        onStepClick={(idx) => {
          const target = (idx + 1) as SetupStep;
          if (target < step) goToStep(target);
          else if (target <= maxReachedStep) {
            if (step === 1 && !validateStep1()) return;
            if (step === 2 && !validateStep2()) return;
            goToStep(target);
          }
        }}
      />

      <div className="flex min-h-dvh flex-1 flex-col lg:col-span-7 lg:h-full lg:min-h-0 lg:overflow-y-auto">
        <SetupTopChrome
          brandName={brandName}
          step={step}
          submitting={submitting}
          finishStatus={finishStatus}
          inDesktop={inDesktop}
          macDesktop={macDesktop}
          hasTopChrome={hasTopChrome}
          desktopServerLabel={desktopServerLabel}
          localeReady={localeReady}
          onSwitchServer={handleSwitchServer}
          onLocaleChange={handleLocaleChange}
        />

        <main className="flex flex-1 items-start justify-center px-4 pt-6 pb-[max(2.5rem,calc(1.5rem+var(--tone-safe-bottom)))] sm:px-6 sm:py-8 lg:px-10 lg:pt-14 lg:pb-10 xl:px-14 xl:pt-16">
          <div className="w-full max-w-xl space-y-6">
            <nav aria-label={t("setup.stepIndicator", { step })} className="lg:hidden">
              <ToneStepper
                orientation="horizontal"
                steps={stepperSteps}
                currentIndex={step - 1}
                onStepClick={(idx) => {
                  const target = (idx + 1) as SetupStep;
                  if (target < step) goToStep(target);
                }}
              />
            </nav>

            <ToneTransitionPanel
              activeKey={step}
              direction={navDirection}
              spring="snappy"
              className="space-y-5"
            >
              <h1 className="text-[length:var(--tone-text-xl)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {currentTitle}
              </h1>

              {error && (
                <ToneAlert
                  tone="destructive"
                  title={isZh ? "初始化遇到问题" : "Setup issue"}
                  locale={toneLocale}
                  dismissible
                  onDismiss={() => setError(null)}
                >
                  {error}
                </ToneAlert>
              )}

              {step === 1 && (
                <SetupStepWorkspace
                  mode={mode}
                  onModeChange={(next) => {
                    setMode(next);
                    syncModeDefaultPreset(next);
                    if (error) setError(null);
                  }}
                  presets={extensionPresets}
                  selectedPresetId={selectedPresetId}
                  onSelectPreset={setSelectedPresetId}
                  orgName={orgName}
                  onOrgNameChange={(val) => {
                    setOrgName(val);
                    if (error) setError(null);
                  }}
                  baseCurrency={baseCurrency}
                  onBaseCurrencyChange={setBaseCurrency}
                  timezone={timezone}
                  onTimezoneChange={setTimezone}
                  error={error}
                  orgRequiredMsg={t("setup.error.orgRequired")}
                  orgNameInputRef={orgNameInputRef}
                  toneLocale={toneLocale}
                  isZh={isZh}
                  labels={{
                    step1Title: t("setup.step1.title"),
                    opcTitle: t("setup.mode.opc.title"),
                    enterpriseTitle: t("setup.mode.enterprise.title"),
                    orgName: t("setup.orgName"),
                    orgNamePlaceholder: t("setup.orgNamePlaceholder"),
                    next: t("common.next"),
                  }}
                  onNext={() => {
                    if (validateStep1()) goToStep(2);
                  }}
                />
              )}

              {step === 2 && (
                <SetupStepAccount
                  username={username}
                  onUsernameChange={(val) => {
                    setUsername(val);
                    if (error) setError(null);
                  }}
                  password={password}
                  onPasswordChange={(val) => {
                    setPassword(val);
                    if (error) setError(null);
                  }}
                  setupTokenRequired={setupTokenRequired}
                  setupToken={setupToken}
                  onSetupTokenChange={(val) => {
                    setSetupToken(val);
                    if (error) setError(null);
                  }}
                  error={error}
                  errorKeys={{
                    usernameRequired: t("setup.error.usernameRequired"),
                    passwordLength: t("setup.error.passwordLength"),
                    tokenRequired: t("setup.tokenRequired"),
                  }}
                  passwordInputRef={passwordInputRef}
                  toneLocale={toneLocale}
                  isZh={isZh}
                  labels={{
                    username: t("setup.username"),
                    usernamePlaceholder: t("setup.usernamePlaceholder"),
                    password: t("setup.password"),
                    passwordPlaceholder: t("setup.passwordPlaceholder"),
                    passwordRuleMet: t("setup.passwordRuleMet"),
                    passwordRuleProgress: t("setup.passwordRuleProgress", {
                      count: Math.min(password.length, MIN_PASSWORD_LENGTH),
                    }),
                    tokenLabel: t("setup.tokenLabel"),
                    tokenPlaceholder: t("setup.tokenPlaceholder"),
                    back: t("common.back"),
                    next: t("common.next"),
                  }}
                  onBack={() => goToStep(1)}
                  onNext={() => {
                    if (validateStep2()) goToStep(3);
                  }}
                />
              )}

              {step === 3 && (
                <div className="space-y-5">
                  <FabricLinkPulse
                    status={linkPulseStatus}
                    provider={linkPulseProvider}
                    latencyMs={
                      probeState.status === "ok"
                        ? probeState.latencyMs
                        : (matchedOnlineLocalServer?.latency_ms ?? null)
                    }
                    discoveredCount={linkPulseDiscoveredCount}
                  />

                  <SetupStepModelBody
                    inDesktop={inDesktop}
                    desktopReadyHarnesses={desktopReadyHarnesses}
                    desktopSelectedFolder={desktopSelectedFolder}
                    onlineLocalServer={onlineLocalServer}
                    readyCliRuntime={readyCliRuntime}
                    providerGroup={providerGroup}
                    providerGroupOptions={providerGroupOptions}
                    catalogTotal={catalogTotal}
                    customMode={customMode}
                    selectedEntry={selectedEntry}
                    featuredProviderOptions={featuredProviderOptions}
                    providerIsLocal={providerIsLocal}
                    activeProviderDisplayName={activeProviderDisplayName}
                    providerApiKey={providerApiKey}
                    providerModel={providerModel}
                    providerProtocol={providerProtocol}
                    providerBaseUrl={providerBaseUrl}
                    endpointPreview={endpointPreview}
                    modelChoices={modelChoices}
                    showAdvancedProvider={showAdvancedProvider}
                    advancedOverrideCount={advancedOverrideCount}
                    pasteMeta={pasteMeta}
                    detectedProviderName={detectedProviderName}
                    discoveringModels={discoveringModels}
                    probing={probing}
                    probeState={probeState}
                    submitting={submitting}
                    finishStatus={finishStatus}
                    error={error}
                    apiKeyInputRef={apiKeyInputRef}
                    onPickDesktopFolder={() => void handlePickDesktopFolder()}
                    onUseLocalHarnessFinish={() => void handleFinish(false, true)}
                    onUseLocalServer={handleUseLocalServer}
                    onProviderGroupChange={handleProviderGroupChange}
                    onOpenCatalogDialog={() => setCatalogDialogOpen(true)}
                    onSelectFeaturedSlug={(slug) => {
                      const entry = visibleFeatured.find((item) => item.slug === slug);
                      if (!entry) return;
                      applyCatalogEntry(entry, true);
                      setDetectedProviderName(null);
                      setPasteMeta(null);
                    }}
                    onApiKeyChange={handleApiKeyChange}
                    onApiKeyPaste={handleApiKeyPaste}
                    onModelChange={(val) => {
                      setProviderModel(val);
                      setProbeState({ status: "idle" });
                    }}
                    onDiscoverModels={() => void handleDiscoverModels()}
                    onShowAdvancedChange={setShowAdvancedProvider}
                    onProtocolChange={(val) => {
                      setProviderProtocol(val);
                      setProbeState({ status: "idle" });
                    }}
                    onBaseUrlChange={(val) => {
                      setProviderBaseUrl(val);
                      setProbeState({ status: "idle" });
                    }}
                    onDismissProbeError={() => setProbeState({ status: "idle" })}
                    onProbeDraft={() => void handleProbeDraft()}
                    onBack={() => goToStep(2)}
                    onSkipWithDemo={() => void handleFinish(true)}
                    onFinish={() => void handleFinish(false)}
                  />

                  <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
                    <ToneCheckbox
                      size="sm"
                      checked={diagnosticsConsent}
                      onCheckedChange={setDiagnosticsConsent}
                      label={t("setup.diagnostics.label")}
                      description={t("setup.diagnostics.desc")}
                    />
                  </div>
                </div>
              )}
            </ToneTransitionPanel>
          </div>
        </main>
      </div>

      <CatalogPickerDialog
        open={catalogDialogOpen}
        onClose={() => setCatalogDialogOpen(false)}
        selectedSlug={customMode ? undefined : selectedEntry.slug}
        onSelect={(entry) => {
          applyCatalogEntry(entry, true);
          setDetectedProviderName(null);
          setPasteMeta(null);
        }}
        onSelectCustom={selectCustomProvider}
      />
    </div>
  );
}
