import {
  ArrowLeft,
  FolderPlus,
  KeyRound,
  Laptop,
  Play,
  Radio,
  RefreshCw,
  Search,
  Server,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "@/api";
import {
  FabricLinkPulse,
  type FabricLinkProviderInfo,
  type FabricLinkStatus,
} from "@/components/fabric-visuals/FabricLinkPulse";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneField } from "@/components/ui/field";
import { ToneScrollHeader } from "@/components/ui/glass";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLocaleSwitcher, type ToneLocaleOption } from "@/components/ui/locale-switcher";
import { ToneProgress } from "@/components/ui/progress";
import { ToneRadioGroup, type ToneRadioOption } from "@/components/ui/radio-group";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { ToneStepper, type ToneStepperStep } from "@/components/ui/stepper";
import { toneToast } from "@/components/ui/toaster";
import { ToneToggleGroup } from "@/components/ui/toggle-group";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { SetupHeroIllustration } from "@/components/visuals/WorkspaceIllustrations";
import type { AppLocale } from "@/lib/brand";
import { formatDesktopPathTail, getDesktopBridge } from "@/lib/desktop-bridge";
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
import { toneCn } from "@/lib/tone-cn";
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
import { FdbaseMark } from "./FdbaseMark";
import { ProviderLogo } from "./ProviderLogo";
import { SetupStepAccount } from "./setup/SetupStepAccount";
import { SetupStepWorkspace } from "./setup/SetupStepWorkspace";
import { useSetupDesktopContext } from "./setup/useSetupDesktopContext";

interface SetupViewProps {
  initialLocale?: AppLocale;
  initialCurrency?: string;
  initialMode?: OrgMode;
  setupTokenRequired?: boolean;
  onCompleted: (result: { demoMode: boolean; response: SetupBootstrapResponse }) => void;
  onAlreadyInitialized: () => void;
}

type SetupStep = 1 | 2 | 3;

const LOCALE_OPTIONS: ReadonlyArray<ToneLocaleOption> = [
  { value: "zh-CN", label: "中文", shortLabel: "中文", htmlLang: "zh-CN" },
  { value: "en", label: "English", shortLabel: "EN", htmlLang: "en" },
];

const PROTOCOL_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "openai", label: "OpenAI Chat Completions" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic", label: "Anthropic Messages" },
  { value: "gemini", label: "Google Gemini" },
];

const MIN_PASSWORD_LENGTH = 8;
const MAX_FEATURED_PER_GROUP = 6;

function isImeEnter(e: React.KeyboardEvent): boolean {
  return e.key === "Enter" && !isImeComposing(e);
}

function normalizeProtocolOption(raw?: string): GatewayProtocol {
  if (raw === "anthropic" || raw === "openai_responses" || raw === "gemini") {
    return raw;
  }
  return "openai";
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

  // Step 1: Workspace mode & configurable currency/timezone
  const [mode, setMode] = useState<OrgMode>(initialMode ?? "opc");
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
  const initialGroup: CatalogGroupBucket =
    (initialLocale ?? locale) === "zh-CN" ? "domestic" : "global";
  const initialDefaultPreset: CatalogEntry =
    (FALLBACK_GATEWAY_PRESETS.find(
      (p) => p.slug === (initialGroup === "domestic" ? "deepseek" : "openai"),
    ) as CatalogEntry | undefined) ?? (FALLBACK_GATEWAY_PRESETS[0] as CatalogEntry);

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
  const [probeState, setProbeState] = useState<
    { status: "idle" } | { status: "ok"; latencyMs: number } | { status: "error"; message: string }
  >({ status: "idle" });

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

  const visibleFeatured = useMemo(() => {
    const list = groupedCatalog[providerGroup].filter((p) => !p.tier || p.tier === "curated");
    const sliced = list.slice(0, MAX_FEATURED_PER_GROUP) as CatalogEntry[];
    if (
      !customMode &&
      resolveCatalogGroup(selectedEntry) === providerGroup &&
      !sliced.some((p) => p.slug === selectedEntry.slug)
    ) {
      return [selectedEntry, ...sliced.slice(0, MAX_FEATURED_PER_GROUP - 1)];
    }
    return sliced;
  }, [customMode, groupedCatalog, providerGroup, selectedEntry]);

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

  const resolvedOrgName = orgName.trim() || (mode === "opc" ? t("setup.defaultWorkspaceName") : "");
  const endpointPreview = useMemo(
    () => buildGatewayEndpointPreview(providerProtocol, providerBaseUrl, providerModel),
    [providerProtocol, providerBaseUrl, providerModel],
  );
  const advancedOverrideCount = useMemo(() => {
    if (customMode) return 2;
    let count = 0;
    if (providerProtocol !== selectedEntry.protocol) count += 1;
    if (providerBaseUrl.trim() && providerBaseUrl.trim() !== selectedEntry.base_url) count += 1;
    return count;
  }, [customMode, providerProtocol, providerBaseUrl, selectedEntry]);

  const modelChoices = useMemo(() => {
    const merged = new Set<string>();
    for (const id of discoveredModelIds) {
      if (id.trim()) merged.add(id.trim());
    }
    for (const id of selectedEntry.sample_models ?? []) {
      if (id.trim()) merged.add(id.trim());
    }
    return [...merged];
  }, [discoveredModelIds, selectedEntry]);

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
    const matched =
      catalogItems.find((item) => item.slug === server.engine) ??
      ({
        slug: server.engine || "ollama",
        name: server.engine.toUpperCase(),
        region: "local",
        group: "local",
        protocol: normalizeProtocolOption(server.protocol),
        base_url: server.base_url || "http://127.0.0.1:11434/v1",
        pricing_currency: "USD",
        is_local: true,
        sample_models: server.models,
      } as CatalogEntry);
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
    if (pasted.includes("\n") || /^curl\s+/i.test(pasted.trim()) || pasted.trim().startsWith("{")) {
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
    if (mode === "enterprise" && !orgName.trim()) {
      setError(t("setup.error.orgRequired"));
      orgNameInputRef.current?.focus();
      return false;
    }
    setError(null);
    return true;
  }

  function validateStep2(): boolean {
    if (!username.trim()) {
      setError(t("setup.error.usernameRequired"));
      return false;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(t("setup.error.passwordLength"));
      passwordInputRef.current?.focus();
      return false;
    }
    if (setupTokenRequired && !setupToken.trim()) {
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
      const response = await api.bootstrapSetup({
        org_name: resolvedOrgName,
        mode,
        base_currency: baseCurrency,
        default_locale: locale,
        default_timezone: timezone.trim() || detectBrowserTimezone(),
        username: username.trim(),
        display_name: username.trim(),
        password,
        ...(setupTokenRequired && setupToken.trim() ? { setup_token: setupToken.trim() } : {}),
        ...(!omitProvider
          ? {
              provider: {
                preset_slug: customMode ? "custom" : selectedEntry.slug,
                name: providerName.trim() || selectedEntry.name,
                protocol: providerProtocol,
                auth_mode: providerIsLocal ? "none" : "api_key",
                pricing_currency: providerCurrency,
                base_url: providerBaseUrl.trim() || selectedEntry.base_url,
                api_key: providerIsLocal ? "" : providerApiKey.trim(),
                is_local: providerIsLocal,
                default_model: providerModel.trim() || selectedEntry.sample_models?.[0] || "",
              },
            }
          : {}),
      });
      if (desktopSelectedFolder) {
        try {
          window.localStorage.setItem("fdbase.desktop.initialWorkDir", desktopSelectedFolder);
        } catch {
          // ignore
        }
      }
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

  const matchedOnlineLocalServer = useMemo(() => {
    if (!providerIsLocal || !onlineLocalServer) return null;
    if (!customMode && onlineLocalServer.engine === selectedEntry.slug) return onlineLocalServer;
    const norm = (u?: string) => (u ?? "").trim().replace(/\/+$/, "").toLowerCase();
    if (onlineLocalServer.base_url && norm(providerBaseUrl) === norm(onlineLocalServer.base_url)) {
      return onlineLocalServer;
    }
    return null;
  }, [customMode, onlineLocalServer, providerBaseUrl, providerIsLocal, selectedEntry.slug]);

  const linkPulseStatus: FabricLinkStatus =
    probing || discoveringModels || parsingPaste
      ? "probing"
      : probeState.status === "error"
        ? "error"
        : probeState.status === "ok" || matchedOnlineLocalServer !== null
          ? "connected"
          : "idle";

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

  const linkPulseDiscoveredCount =
    discoveredModelIds.length > 0
      ? discoveredModelIds.length
      : matchedOnlineLocalServer?.models.length || null;

  return (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)] lg:grid lg:h-dvh lg:grid-cols-12 lg:overflow-hidden"
    >
      <aside className="relative hidden overflow-hidden border-r border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:col-span-5 lg:flex lg:h-full lg:flex-col lg:justify-between">
        <img
          src="/brand-hero-light.jpg"
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center opacity-55 select-none dark:hidden"
        />
        <img
          src="/brand-hero-dark.jpg"
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 hidden h-full w-full object-cover object-center opacity-65 select-none dark:block"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[var(--tone-bg-surface)]/80 via-[var(--tone-bg-surface)]/35 to-[var(--tone-bg-surface)]/95"
        />

        <div
          className={toneCn(
            "relative z-10 flex items-center gap-2.5 px-7",
            macDesktop ? "desktop-drag-region pt-10" : "pt-6",
          )}
        >
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]">
            <FdbaseMark
              size={20}
              animated
              state={submitting ? "thinking" : finishStatus === "success" ? "success" : "idle"}
            />
          </div>
          <div className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            {brandName}
          </div>
        </div>

        <div className="relative z-10 flex flex-1 items-center justify-center px-7 py-4">
          <SetupHeroIllustration
            size="lg"
            animated
            className="tone-view-enter max-w-[260px] opacity-95"
          />
        </div>

        <nav aria-label={t("setup.stepIndicator", { step })} className="relative z-10 px-7 pb-7">
          <ToneStepper
            orientation="vertical"
            steps={stepperSteps}
            currentIndex={step - 1}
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
        </nav>
      </aside>

      <div className="flex min-h-dvh flex-1 flex-col lg:col-span-7 lg:h-full lg:min-h-0 lg:overflow-y-auto">
        <ToneScrollHeader
          sticky
          blur
          threshold={8}
          className={toneCn(
            "flex-col items-stretch px-4 pt-[max(0.75rem,var(--tone-safe-top))] pb-3 lg:hidden",
            inDesktop && "desktop-drag-region",
            macDesktop && "pl-[84px]",
          )}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <FdbaseMark
                size={22}
                tone="ink"
                animated
                state={submitting ? "thinking" : finishStatus === "success" ? "success" : "idle"}
              />
              <div className="truncate text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {brandName}
              </div>
            </div>
            <div className="desktop-no-drag flex items-center gap-1.5">
              {inDesktop && !hasTopChrome && (
                <ToneButton variant="ghost" size="xs" onClick={handleSwitchServer}>
                  <Server
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("desktop.switchServer")}
                </ToneButton>
              )}
              <ToneLocaleSwitcher
                key={`setup-locale-m-${localeReady ? "ready" : "boot"}`}
                variant="segmented"
                size="sm"
                ariaLabel={t("common.language")}
                locale={toneLocale}
                locales={LOCALE_OPTIONS}
                value={locale}
                onValueChange={(next) => handleLocaleChange(next as AppLocale)}
              />
            </div>
          </div>
          <ToneProgress
            value={step}
            max={3}
            size="sm"
            ariaLabel={t("setup.stepIndicator", { step })}
            locale={toneLocale}
            className="mt-2.5"
          />
        </ToneScrollHeader>

        <div
          className={toneCn(
            "hidden items-center justify-end gap-2 px-8 lg:flex xl:px-12",
            inDesktop && "desktop-drag-region",
            macDesktop ? "pt-8" : "pt-6",
          )}
        >
          <div className="desktop-no-drag flex items-center gap-2">
            {inDesktop && !hasTopChrome && (
              <ToneButton
                variant="ghost"
                size="sm"
                onClick={handleSwitchServer}
                className="max-w-[220px] gap-1.5 font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <Server
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate">
                  {desktopServerLabel
                    ? `${desktopServerLabel} · ${t("desktop.switchServer")}`
                    : t("desktop.switchServer")}
                </span>
              </ToneButton>
            )}
            <ToneLocaleSwitcher
              key={`setup-locale-d-${localeReady ? "ready" : "boot"}`}
              variant="segmented"
              size="sm"
              ariaLabel={t("common.language")}
              locale={toneLocale}
              locales={LOCALE_OPTIONS}
              value={locale}
              onValueChange={(next) => handleLocaleChange(next as AppLocale)}
            />
          </div>
        </div>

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
                    if (error) setError(null);
                  }}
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

                  {inDesktop && desktopReadyHarnesses.length > 0 && (
                    <ToneCallout
                      tone="success"
                      title={t("setup.localHarnessTitle")}
                      icon={
                        <Laptop
                          className="h-4 w-4"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      }
                      action={
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            disabled={submitting}
                            onClick={() => void handlePickDesktopFolder()}
                          >
                            <FolderPlus
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {desktopSelectedFolder
                              ? formatDesktopPathTail(desktopSelectedFolder)
                              : t("setup.pickWorkDir")}
                          </ToneButton>
                          <ToneButton
                            variant="primary"
                            size="xs"
                            loading={submitting}
                            onClick={() => void handleFinish(false, true)}
                          >
                            {t("setup.localHarnessBtn")}
                          </ToneButton>
                        </div>
                      }
                      locale={toneLocale}
                    >
                      <span className="font-mono text-[length:var(--tone-text-xs)]">
                        {t("setup.localHarnessDetected", {
                          engines: desktopReadyHarnesses
                            .map((h) => h.display_name || h.id)
                            .join(" / "),
                        })}
                      </span>
                    </ToneCallout>
                  )}

                  {(onlineLocalServer || readyCliRuntime) && (
                    <ToneCallout
                      tone="success"
                      title={null}
                      icon={<ToneStatusIcon tone="success" size={14} block />}
                      action={
                        onlineLocalServer ? (
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            onClick={() => handleUseLocalServer(onlineLocalServer)}
                          >
                            {t("fabric.setup.useNow")}
                          </ToneButton>
                        ) : undefined
                      }
                    >
                      <span className="font-medium text-[var(--tone-ink)]">
                        {onlineLocalServer
                          ? t("fabric.setup.localModelDetected", {
                              engine: onlineLocalServer.engine,
                              count: onlineLocalServer.models.length,
                            })
                          : t("fabric.setup.localCliDetected", {
                              name: readyCliRuntime?.display_name ?? readyCliRuntime?.engine ?? "",
                            })}
                      </span>
                    </ToneCallout>
                  )}

                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <ToneSegmentedControl
                        aria-label={t("setup.step.model")}
                        size="sm"
                        options={providerGroupOptions}
                        value={providerGroup}
                        onChange={handleProviderGroupChange}
                        className="max-w-full"
                      />
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        className="tone-tabular"
                        onClick={() => setCatalogDialogOpen(true)}
                      >
                        <Search
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("fabric.setup.allCatalogBtn", {
                          count: Math.max(200, Math.floor(catalogTotal / 10) * 10),
                        })}
                      </ToneButton>
                    </div>

                    <ToneRadioGroup
                      variant="cards"
                      orientation="horizontal"
                      ariaLabel={t("setup.step.model")}
                      locale={toneLocale}
                      value={customMode ? "" : selectedEntry.slug}
                      onValueChange={(slug) => {
                        const entry = visibleFeatured.find((item) => item.slug === slug);
                        if (!entry) return;
                        applyCatalogEntry(entry, true);
                        setDetectedProviderName(null);
                        setPasteMeta(null);
                      }}
                      options={featuredProviderOptions}
                      className="[&_[role=radiogroup]]:sm:grid-cols-2"
                    />
                  </div>

                  <div className="space-y-4">
                    {providerIsLocal ? (
                      <ToneCallout
                        tone="neutral"
                        title={null}
                        icon={
                          <Server
                            className="h-4 w-4"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        }
                      >
                        {t("setup.provider.localReady")}
                      </ToneCallout>
                    ) : (
                      <ToneField
                        htmlFor="setup-provider-key"
                        label={`${activeProviderDisplayName} · ${t("setup.provider.apiKey")}`}
                        required
                        invalid={error === t("setup.error.providerKeyRequired")}
                        hint={
                          pasteMeta || detectedProviderName ? (
                            <ToneBadge tone="success">
                              {pasteMeta && pasteMeta.key_count > 0
                                ? t("fabric.setup.pasteDetected", {
                                    name:
                                      detectedProviderName ||
                                      pasteMeta.provider_name ||
                                      activeProviderDisplayName,
                                    count: pasteMeta.key_count,
                                  })
                                : t("fabric.setup.pasteDetectedNoKey", {
                                    name:
                                      detectedProviderName ||
                                      pasteMeta?.provider_name ||
                                      activeProviderDisplayName,
                                  })}
                            </ToneBadge>
                          ) : undefined
                        }
                      >
                        <ToneInput
                          ref={apiKeyInputRef}
                          id="setup-provider-key"
                          name="fdbase-provider-api-key"
                          type="password"
                          autoComplete="off"
                          data-1p-ignore="true"
                          data-lpignore="true"
                          data-bwignore="true"
                          data-form-type="other"
                          togglePassword
                          leadingIcon={
                            <KeyRound
                              className="h-4 w-4"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          }
                          value={providerApiKey}
                          onChange={(e) => handleApiKeyChange(e.target.value)}
                          onPaste={handleApiKeyPaste}
                          onKeyDown={(e) => {
                            if (isImeEnter(e) && !submitting) {
                              e.preventDefault();
                              void handleFinish(false);
                            }
                          }}
                          placeholder={t("fabric.setup.pastePlaceholder")}
                          className="font-mono"
                        />
                      </ToneField>
                    )}

                    {/* Model Input + Tone Interactive Chip Picker (replaces native datalist) */}
                    <div className="space-y-1.5">
                      <ToneField htmlFor="setup-provider-model" label={t("setup.provider.model")}>
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                          <div className="min-w-0 flex-1">
                            <ToneInput
                              id="setup-provider-model"
                              size="sm"
                              value={providerModel}
                              onChange={(e) => {
                                setProviderModel(e.target.value);
                                setProbeState({ status: "idle" });
                              }}
                              onKeyDown={(e) => {
                                if (isImeEnter(e) && !e.defaultPrevented && !submitting) {
                                  e.preventDefault();
                                  void handleFinish(false);
                                }
                              }}
                              placeholder={selectedEntry.sample_models?.[0] || "gpt-5.4"}
                              className="font-mono"
                            />
                          </div>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            className="shrink-0"
                            loading={discoveringModels}
                            onClick={() => void handleDiscoverModels()}
                          >
                            <RefreshCw
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("fabric.setup.fetchModels")}
                          </ToneButton>
                        </div>
                      </ToneField>
                      {modelChoices.length > 0 && (
                        <ToneToggleGroup
                          multiple={false}
                          size="sm"
                          ariaLabel={t("setup.provider.model")}
                          locale={toneLocale}
                          value={modelChoices.includes(providerModel) ? [providerModel] : []}
                          onValueChange={(next) => {
                            const chosen = next[0];
                            if (!chosen) return;
                            setProviderModel(chosen);
                            setProbeState({ status: "idle" });
                          }}
                          items={modelChoices.slice(0, 6).map((id) => ({
                            value: id,
                            label: <span className="font-mono">{id}</span>,
                          }))}
                          className="flex-wrap pt-1"
                        />
                      )}
                    </div>

                    <ToneCollapsible
                      open={showAdvancedProvider}
                      onOpenChange={setShowAdvancedProvider}
                      trigger={
                        <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)]">
                          {advancedOverrideCount > 0
                            ? t("fabric.setup.advancedCount", { count: advancedOverrideCount })
                            : t("setup.provider.advanced")}
                        </span>
                      }
                    >
                      <div className="space-y-3 pt-2">
                        <div className="grid gap-3 sm:grid-cols-2">
                          <ToneField
                            htmlFor="setup-provider-protocol"
                            label={t("settings.providers.protocol")}
                          >
                            <ToneSelect
                              id="setup-provider-protocol"
                              size="sm"
                              value={providerProtocol}
                              onValueChange={(val) => {
                                setProviderProtocol(val as GatewayProtocol);
                                setProbeState({ status: "idle" });
                              }}
                              options={PROTOCOL_OPTIONS}
                              aria-label={t("settings.providers.protocol")}
                            />
                          </ToneField>
                          <ToneField
                            htmlFor="setup-provider-url"
                            label={t("setup.provider.baseUrl")}
                          >
                            <ToneInput
                              id="setup-provider-url"
                              size="sm"
                              value={providerBaseUrl}
                              onChange={(e) => {
                                setProviderBaseUrl(e.target.value);
                                setProbeState({ status: "idle" });
                              }}
                              className="font-mono"
                            />
                          </ToneField>
                        </div>
                        {endpointPreview.url && (
                          <div className="space-y-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            <div className="truncate">
                              {t("fabric.setup.endpointPreview", {
                                method: endpointPreview.method,
                                url: endpointPreview.url,
                              })}
                            </div>
                            {endpointPreview.anthropicTrailingV1Warning && (
                              <div className="font-sans text-[var(--tone-warning)]">
                                {t("fabric.setup.anthropicV1Hint")}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </ToneCollapsible>

                    {probeState.status === "ok" && (
                      <ToneCallout
                        tone="success"
                        title={null}
                        icon={<ToneStatusIcon tone="success" size={14} block />}
                        locale={toneLocale}
                      >
                        <span className="tone-tabular font-medium text-[var(--tone-ink)]">
                          {t("fabric.setup.probeOk", { ms: probeState.latencyMs })}
                        </span>
                      </ToneCallout>
                    )}
                    {probeState.status === "error" && (
                      <ToneAlert
                        tone="destructive"
                        title={isZh ? "连接探测失败" : "Connection test failed"}
                        locale={toneLocale}
                        dismissible
                        onDismiss={() => setProbeState({ status: "idle" })}
                        action={
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            loading={probing}
                            onClick={() => void handleProbeDraft()}
                          >
                            {t("fabric.setup.testConnection")}
                          </ToneButton>
                        }
                      >
                        {probeState.message}
                      </ToneAlert>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <ToneButton
                      variant="secondary"
                      size="md"
                      disabled={submitting}
                      onClick={() => goToStep(2)}
                    >
                      <ArrowLeft
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("common.back")}
                    </ToneButton>

                    <div className="flex flex-wrap items-center gap-2">
                      <ToneButton
                        variant="ghost"
                        size="md"
                        disabled={submitting}
                        onClick={() => void handleFinish(true)}
                      >
                        <Play
                          className="h-4 w-4"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("setup.skipWithDemo")}
                      </ToneButton>
                      <ToneButton
                        variant="secondary"
                        size="md"
                        loading={probing}
                        disabled={submitting}
                        onClick={() => void handleProbeDraft()}
                      >
                        <Radio
                          className="h-4 w-4"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("fabric.setup.testConnection")}
                      </ToneButton>
                      <ToneStatefulButton
                        variant="primary"
                        size="md"
                        status={finishStatus}
                        locale={toneLocale}
                        idleLabel={t("setup.finishAndStart")}
                        loadingLabel={isZh ? "正在初始化…" : "Setting up…"}
                        successLabel={isZh ? "初始化完成" : "Workspace ready"}
                        errorLabel={isZh ? "重试完成" : "Retry setup"}
                        onClick={() => void handleFinish(false)}
                      />
                    </div>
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
