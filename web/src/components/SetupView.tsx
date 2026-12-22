import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  FolderPlus,
  KeyRound,
  Laptop,
  Play,
  Radio,
  RefreshCw,
  Search,
  Server,
  User,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneField } from "@/components/ui/field";
import { ToneScrollHeader } from "@/components/ui/glass";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { TonePageTransition, type TonePageTransitionKind } from "@/components/ui/page-transition";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneProgress } from "@/components/ui/progress";
import { ToneRadioGroup, type ToneRadioOption } from "@/components/ui/radio-group";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneStepper, type ToneStepperStep } from "@/components/ui/stepper";
import { toneToast } from "@/components/ui/toaster";
import type { AppLocale } from "@/lib/brand";
import {
  type DesktopDiscoveredCliAgent,
  formatDesktopPathTail,
  getDesktopBridge,
  isFDBaseDesktop,
  isMacDesktop,
} from "@/lib/desktop-bridge";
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

import {
  FabricLinkPulse,
  type FabricLinkProviderInfo,
  type FabricLinkStatus,
} from "@/components/fabric-visuals/FabricLinkPulse";
import { CatalogPickerDialog } from "./CatalogPickerDialog";
import { FdbaseMark } from "./FdbaseMark";
import { ProviderLogo } from "./ProviderLogo";

interface SetupViewProps {
  initialLocale?: AppLocale;
  initialCurrency?: string;
  initialMode?: OrgMode;
  setupTokenRequired?: boolean;
  onCompleted: (result: { demoMode: boolean; response: SetupBootstrapResponse }) => void;
  onAlreadyInitialized: () => void;
}

type SetupStep = 1 | 2 | 3;

const LOCALE_OPTIONS: ReadonlyArray<ToneSegmentedOption<AppLocale>> = [
  { value: "zh-CN", label: "中文" },
  { value: "en", label: "EN" },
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

function useSetupDesktopContext(step: SetupStep) {
  const inDesktop = isFDBaseDesktop();
  const [desktopPlatform, setDesktopPlatform] = useState<string | undefined>(undefined);
  const [desktopServerLabel, setDesktopServerLabel] = useState("");
  const [desktopReadyHarnesses, setDesktopReadyHarnesses] = useState<DesktopDiscoveredCliAgent[]>(
    [],
  );
  const [desktopSelectedFolder, setDesktopSelectedFolder] = useState<string>("");

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    void Promise.allSettled([
      typeof bridge.getAppInfo === "function" ? bridge.getAppInfo() : Promise.resolve(null),
      typeof bridge.getActiveServer === "function"
        ? bridge.getActiveServer()
        : Promise.resolve(null),
    ]).then(([infoRes, srvRes]) => {
      if (!active) return;
      const info = infoRes.status === "fulfilled" ? infoRes.value : null;
      const srv = srvRes.status === "fulfilled" ? srvRes.value : null;
      if (info?.platform) setDesktopPlatform(info.platform);
      const rawUrl = info?.serverOrigin || srv?.url || "";
      let host = "";
      try {
        host = rawUrl ? new URL(rawUrl).host : "";
      } catch {
        host = rawUrl;
      }
      setDesktopServerLabel(info?.serverAlias || srv?.alias || host || srv?.name || "");
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (step !== 3) return;
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.discoverLocalIntelligence !== "function") return;
    let active = true;
    bridge
      .discoverLocalIntelligence()
      .then((res) => {
        if (!active || !res) return;
        const all = res.installed_agents?.length ? res.installed_agents : res.cli_agents;
        setDesktopReadyHarnesses(all.filter((a) => a.available && a.auth_ready));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [step]);

  const handleSwitchServer = useCallback(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const fn = bridge.showServerSwitcher ?? bridge.openServerLauncher;
    if (typeof fn === "function") {
      void fn();
    }
  }, []);

  const handlePickDesktopFolder = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.selectAllowedRoot !== "function") return;
    try {
      const res = await bridge.selectAllowedRoot();
      if (res?.selectedPath) setDesktopSelectedFolder(res.selectedPath);
    } catch {
      // Ignore cancel.
    }
  }, []);

  return {
    inDesktop,
    macDesktop: isMacDesktop(desktopPlatform),
    desktopServerLabel,
    desktopReadyHarnesses,
    desktopSelectedFolder,
    handleSwitchServer,
    handlePickDesktopFolder,
  };
}

export function SetupView({
  initialLocale,
  initialMode,
  setupTokenRequired = false,
  onCompleted,
  onAlreadyInitialized,
}: SetupViewProps) {
  const { locale, toneLocale, localeReady, hasExplicitLocale, setLocale, brandName, t } = useI18n();

  const [step, setStep] = useState<SetupStep>(1);
  const [maxReachedStep, setMaxReachedStep] = useState<SetupStep>(1);
  const [navDirection, setNavDirection] = useState<TonePageTransitionKind>("forward");
  const {
    inDesktop,
    macDesktop,
    desktopServerLabel,
    desktopReadyHarnesses,
    desktopSelectedFolder,
    handleSwitchServer,
    handlePickDesktopFolder,
  } = useSetupDesktopContext(step);

  // Step 1: Workspace mode & silent environment defaults
  const [mode, setMode] = useState<OrgMode>(initialMode ?? "opc");
  const [orgName, setOrgName] = useState("");
  const [timezone] = useState<string>(detectBrowserTimezone);
  const [baseCurrency, setBaseCurrency] = useState<string>(() =>
    inferBaseCurrency(detectBrowserTimezone(), initialLocale ?? locale),
  );

  // Step 2: Admin credentials
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");

  // Step 3: Unified Intelligence Fabric ("3-second power on")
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

  // Silent local auto-discovery (only rendered when something online is found)
  const [onlineLocalServer, setOnlineLocalServer] = useState<LocalModelServer | null>(null);
  const [readyCliRuntime, setReadyCliRuntime] = useState<RuntimeInfo | null>(null);

  // Smart paste state
  const [pasteMeta, setPasteMeta] = useState<PasteParseResult | null>(null);
  const [detectedProviderName, setDetectedProviderName] = useState<string | null>(null);
  const [parsingPaste, setParsingPaste] = useState(false);
  const parseDebounceRef = useRef<number | null>(null);

  // Model discovery & live probe
  const [discoveredModelIds, setDiscoveredModelIds] = useState<string[]>([]);
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeState, setProbeState] = useState<
    { status: "idle" } | { status: "ok"; latencyMs: number } | { status: "error"; message: string }
  >({ status: "idle" });

  const [submitting, setSubmitting] = useState(false);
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

  // Load curated provider catalog from backend (never bundle 226 entries)
  useEffect(() => {
    let active = true;
    api
      .searchGatewayCatalog({ limit: 80 })
      .then((res) => {
        if (!active || res.items.length === 0) return;
        setCatalogItems(res.items);
        if (res.total > 0) setCatalogTotal(res.total);
        setSelectedEntry((prev) => {
          const match = res.items.find((item) => item.slug === prev.slug);
          return match ?? prev;
        });
      })
      .catch(() => {
        // Keep minimal offline fallback presets.
      });
    return () => {
      active = false;
    };
  }, []);

  // Silent auto-discovery when entering Step 3
  useEffect(() => {
    if (step !== 3) return;
    let active = true;
    api
      .listRuntimes()
      .then((res) => {
        if (!active) return;
        const server = res.local_models.find((m) => m.status === "online") ?? null;
        const cli =
          res.items.find((rt) => rt.available && rt.auth_ready && rt.engine !== "pi") ?? null;
        setOnlineLocalServer(server);
        setReadyCliRuntime(cli);
      })
      .catch(() => {
        // Silent failure: hide auto-discovery bar.
      });
    return () => {
      active = false;
    };
  }, [step]);

  useEffect(() => {
    return () => {
      if (parseDebounceRef.current !== null) {
        window.clearTimeout(parseDebounceRef.current);
      }
    };
  }, []);

  // Focus the single primary input whenever the step transitions.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (step === 2) {
        passwordInputRef.current?.focus();
      } else if (step === 3 && !providerIsLocal) {
        apiKeyInputRef.current?.focus();
      }
    }, 140);
    return () => window.clearTimeout(timer);
  }, [step, providerIsLocal]);

  const goToStep = useCallback(
    (target: SetupStep) => {
      if (target === step) return;
      setError(null);
      setNavDirection(target > step ? "forward" : "back");
      setStep(target);
      setMaxReachedStep((prev) => (target > prev ? target : prev));
    },
    [step],
  );

  // Escape navigates back one step when not inside an open dialog/listbox or CJK IME composition.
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
      locale === "zh-CN"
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
    [locale, t],
  );

  const stepItems = useMemo(
    () => [
      { id: 1 as const, label: t("setup.step.workspace") },
      { id: 2 as const, label: t("setup.step.account") },
      { id: 3 as const, label: t("setup.step.model") },
    ],
    [t],
  );

  const stepperSteps = useMemo<ReadonlyArray<ToneStepperStep>>(
    () =>
      stepItems.map((item) => ({
        id: String(item.id),
        label: item.label,
        disabled: submitting || (item.id > step && item.id > maxReachedStep),
      })),
    [maxReachedStep, step, stepItems, submitting],
  );

  const modeOptions = useMemo<ReadonlyArray<ToneRadioOption<OrgMode>>>(
    () => [
      {
        value: "opc",
        label: t("setup.mode.opc.title"),
        icon: <User className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
      {
        value: "enterprise",
        label: t("setup.mode.enterprise.title"),
        icon: <Building2 className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
    ],
    [t],
  );

  const featuredProviderOptions = useMemo<ReadonlyArray<ToneRadioOption>>(
    () =>
      visibleFeatured.map((entry) => {
        const label = locale === "zh-CN" && entry.name_zh ? entry.name_zh : entry.name;
        return {
          value: entry.slug,
          label,
          icon: (
            <ProviderLogo
              name={label}
              iconPath={entry.icon_path}
              iconTone={entry.icon_tone}
              iconFrame={entry.icon_frame}
              size={20}
            />
          ),
        };
      }),
    [locale, visibleFeatured],
  );

  const passwordMet = password.length >= MIN_PASSWORD_LENGTH;
  const resolvedOrgName = orgName.trim() || (mode === "opc" ? t("setup.defaultWorkspaceName") : "");

  const endpointPreview = useMemo(
    () => buildGatewayEndpointPreview(providerProtocol, providerBaseUrl, providerModel),
    [providerProtocol, providerBaseUrl, providerModel],
  );

  const advancedOverrideCount = useMemo(() => {
    let count = 0;
    if (customMode) return 2;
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
    setProviderName(locale === "zh-CN" && entry.name_zh ? entry.name_zh : entry.name);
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
            locale === "zh-CN" && matchedCatalog.name_zh
              ? matchedCatalog.name_zh
              : matchedCatalog.name,
          );
          setProviderGroup(resolveCatalogGroup(matchedCatalog));
          setProviderIsLocal(Boolean(matchedCatalog.is_local));
          setProviderCurrency(res.pricing_currency || matchedCatalog.pricing_currency || "USD");
          if (!res.base_url) setProviderBaseUrl(matchedCatalog.base_url);
          if (!res.protocol) setProviderProtocol(normalizeProtocolOption(matchedCatalog.protocol));
          if (!res.model && matchedCatalog.sample_models[0]) {
            setProviderModel(matchedCatalog.sample_models[0]);
          }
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
        // Ignore non-structured input silently while typing.
      } finally {
        setParsingPaste(false);
      }
    },
    [catalogItems, locale],
  );

  function scheduleSmartPaste(raw: string) {
    if (parseDebounceRef.current !== null) {
      window.clearTimeout(parseDebounceRef.current);
    }
    if (!shouldCallParsePaste(raw)) {
      setPasteMeta(null);
      return;
    }
    parseDebounceRef.current = window.setTimeout(() => {
      void runSmartPaste(raw);
    }, 240);
  }

  function handleApiKeyChange(rawValue: string) {
    setProviderApiKey(rawValue);
    setProbeState({ status: "idle" });
    if (error) setError(null);

    const detectedSlug = detectPresetSlugFromApiKey(rawValue);
    if (detectedSlug) {
      const match = catalogItems.find((p) => p.slug === detectedSlug);
      if (match && match.slug !== selectedEntry.slug) {
        applyCatalogEntry(match, true);
        setDetectedProviderName(locale === "zh-CN" && match.name_zh ? match.name_zh : match.name);
      }
    } else if (!rawValue.trim()) {
      setDetectedProviderName(null);
      setPasteMeta(null);
    }

    scheduleSmartPaste(rawValue);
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
      if (ids.length > 0 && !providerModel.trim()) {
        setProviderModel(ids[0]);
      }
      toneToast.success(t("fabric.setup.modelsLoaded", { count: ids.length }));
    } catch (err) {
      const msg = resolveGatewayErrorMessage(
        err,
        t as (k: string) => string,
        t("gateway.err.DISCOVER_HTTP"),
      );
      setError(msg);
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
        const msg = resolveGatewayErrorMessage(
          res.error_code || res.message,
          t as (k: string) => string,
          t("gateway.err.PROBE_FAILED"),
        );
        setProbeState({ status: "error", message: msg });
      }
    } catch (err) {
      const msg = resolveGatewayErrorMessage(
        err,
        t as (k: string) => string,
        t("gateway.err.PROBE_FAILED"),
      );
      setProbeState({ status: "error", message: msg });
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

  function handleStep1Next() {
    if (validateStep1()) goToStep(2);
  }

  function handleStep2Next() {
    if (validateStep2()) goToStep(3);
  }

  function handleStepJump(target: SetupStep) {
    if (submitting || target === step) return;
    if (target < step) {
      goToStep(target);
      return;
    }
    if (target > maxReachedStep) return;
    if (step === 1 && !validateStep1()) return;
    if (step === 2 && !validateStep2()) return;
    goToStep(target);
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
    setError(null);

    try {
      const response = await api.bootstrapSetup({
        org_name: resolvedOrgName,
        mode,
        base_currency: baseCurrency,
        default_locale: locale,
        default_timezone: timezone,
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

      toneToast.success(t("setup.completedToast"));
      onCompleted({ demoMode: skipKey && !useLocalHarness, response });
    } catch (err) {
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
    : locale === "zh-CN" && selectedEntry.name_zh
      ? selectedEntry.name_zh
      : selectedEntry.name;

  const matchedOnlineLocalServer = useMemo(() => {
    if (!providerIsLocal || !onlineLocalServer) return null;
    if (!customMode && onlineLocalServer.engine === selectedEntry.slug) {
      return onlineLocalServer;
    }
    const normalizeUrl = (url?: string) => (url ?? "").trim().replace(/\/+$/, "").toLowerCase();
    if (
      onlineLocalServer.base_url &&
      normalizeUrl(providerBaseUrl) === normalizeUrl(onlineLocalServer.base_url)
    ) {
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

  const linkPulseLatencyMs =
    probeState.status === "ok"
      ? probeState.latencyMs
      : (matchedOnlineLocalServer?.latency_ms ?? null);

  const linkPulseDiscoveredCount =
    discoveredModelIds.length > 0
      ? discoveredModelIds.length
      : matchedOnlineLocalServer && matchedOnlineLocalServer.models.length > 0
        ? matchedOnlineLocalServer.models.length
        : null;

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
    [
      activeProviderDisplayName,
      customMode,
      selectedEntry.icon_frame,
      selectedEntry.icon_path,
      selectedEntry.icon_tone,
    ],
  );

  return (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)] lg:grid lg:h-dvh lg:grid-cols-12 lg:overflow-hidden"
    >
      {/* Desktop Left Brand Showcase Panel */}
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
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[var(--tone-bg-surface)]/75 via-[var(--tone-bg-surface)]/25 to-[var(--tone-bg-surface)]/90"
        />

        {/* Top Brand Lockup */}
        <div
          className={toneCn(
            "relative z-10 flex items-center gap-2.5 px-7",
            macDesktop ? "desktop-drag-region pt-10" : "pt-6",
          )}
        >
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]">
            <FdbaseMark size={20} />
          </div>
          <div className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            {brandName}
          </div>
        </div>

        {/* Bottom Vertical Interactive Stepper */}
        <nav aria-label={t("setup.stepIndicator", { step })} className="relative z-10 px-7 pb-7">
          <ToneStepper
            orientation="vertical"
            steps={stepperSteps}
            currentIndex={step - 1}
            onStepClick={(idx) => handleStepJump((idx + 1) as SetupStep)}
          />
        </nav>
      </aside>

      {/* Right Main Form Stage */}
      <div className="flex min-h-dvh flex-1 flex-col lg:col-span-7 lg:h-full lg:min-h-0 lg:overflow-y-auto">
        {/* Mobile Header */}
        <ToneScrollHeader
          sticky
          blur
          threshold={8}
          className={toneCn(
            "flex-col items-stretch px-4 py-3 lg:hidden",
            inDesktop && "desktop-drag-region",
            macDesktop && "pl-[84px]",
          )}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
                <FdbaseMark size={18} />
              </div>
              <div className="truncate text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {brandName}
              </div>
            </div>

            <div className="desktop-no-drag flex items-center gap-1.5">
              {inDesktop && (
                <ToneButton variant="ghost" size="xs" onClick={handleSwitchServer}>
                  <Server
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("desktop.switchServer")}
                </ToneButton>
              )}
              <ToneSegmentedControl
                key={`setup-locale-m-${localeReady ? "ready" : "boot"}`}
                aria-label={t("common.language")}
                size="sm"
                options={LOCALE_OPTIONS}
                value={locale}
                onChange={handleLocaleChange}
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

        {/* Desktop Minimal Top Bar */}
        <div
          className={toneCn(
            "hidden items-center justify-end gap-2 px-8 lg:flex xl:px-12",
            inDesktop && "desktop-drag-region",
            macDesktop ? "pt-8" : "pt-6",
          )}
        >
          <div className="desktop-no-drag flex items-center gap-2">
            {inDesktop && (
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
            <ToneSegmentedControl
              key={`setup-locale-d-${localeReady ? "ready" : "boot"}`}
              aria-label={t("common.language")}
              size="sm"
              options={LOCALE_OPTIONS}
              value={locale}
              onChange={handleLocaleChange}
            />
          </div>
        </div>

        <main className="flex flex-1 items-start justify-center px-4 py-8 sm:px-6 lg:px-10 lg:pt-14 lg:pb-10 xl:px-14 xl:pt-16">
          <div className="w-full max-w-xl space-y-6">
            {/* Mobile Stepper */}
            <nav aria-label={t("setup.stepIndicator", { step })} className="lg:hidden">
              <ToneStepper
                orientation="horizontal"
                steps={stepperSteps}
                currentIndex={step - 1}
                onStepClick={(idx) => handleStepJump((idx + 1) as SetupStep)}
              />
            </nav>

            <TonePageTransition
              transitionKey={step}
              kind={navDirection}
              mode="presence"
              className="space-y-5"
            >
              <h1 className="text-[length:var(--tone-text-xl)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {currentTitle}
              </h1>

              {error && (
                <ToneAlert tone="destructive" dismissible onDismiss={() => setError(null)}>
                  {error}
                </ToneAlert>
              )}

              {step === 1 && (
                <div className="space-y-6">
                  <ToneRadioGroup
                    variant="cards"
                    orientation="horizontal"
                    ariaLabel={t("setup.step1.title")}
                    locale={toneLocale}
                    value={mode}
                    onValueChange={(next) => {
                      setMode(next);
                      if (error) setError(null);
                    }}
                    options={modeOptions}
                    className="[&_[role=radiogroup]]:sm:grid-cols-2"
                  />

                  <ToneCollapse open={mode === "enterprise"}>
                    <ToneField
                      htmlFor="setup-org-name"
                      label={t("setup.orgName")}
                      required
                      invalid={error === t("setup.error.orgRequired")}
                    >
                      <ToneInput
                        ref={orgNameInputRef}
                        id="setup-org-name"
                        value={orgName}
                        onChange={(e) => {
                          setOrgName(e.target.value);
                          if (error) setError(null);
                        }}
                        onKeyDown={(e) => {
                          if (isImeEnter(e)) {
                            e.preventDefault();
                            handleStep1Next();
                          }
                        }}
                        placeholder={t("setup.orgNamePlaceholder")}
                      />
                    </ToneField>
                  </ToneCollapse>

                  <div className="flex items-center justify-end pt-1">
                    <ToneButton variant="primary" size="md" onClick={handleStep1Next}>
                      {t("common.next")}
                      <ArrowRight
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </div>
              )}

              {step === 2 && (
                <div className="space-y-6">
                  <div className="space-y-4">
                    <ToneField
                      htmlFor="setup-username"
                      label={t("setup.username")}
                      required
                      invalid={error === t("setup.error.usernameRequired")}
                    >
                      <ToneInput
                        id="setup-username"
                        value={username}
                        onChange={(e) => {
                          setUsername(e.target.value);
                          if (error) setError(null);
                        }}
                        onKeyDown={(e) => {
                          if (isImeEnter(e)) {
                            e.preventDefault();
                            passwordInputRef.current?.focus();
                          }
                        }}
                        placeholder={t("setup.usernamePlaceholder")}
                        autoComplete="username"
                        className="font-mono"
                      />
                    </ToneField>

                    <div className="space-y-2">
                      <ToneField
                        htmlFor="setup-password"
                        label={t("setup.password")}
                        required
                        invalid={error === t("setup.error.passwordLength")}
                      >
                        <ToneInput
                          ref={passwordInputRef}
                          id="setup-password"
                          type="password"
                          togglePassword
                          value={password}
                          onChange={(e) => {
                            setPassword(e.target.value);
                            if (error) setError(null);
                          }}
                          onKeyDown={(e) => {
                            if (isImeEnter(e)) {
                              e.preventDefault();
                              handleStep2Next();
                            }
                          }}
                          placeholder={t("setup.passwordPlaceholder")}
                          autoComplete="new-password"
                        />
                      </ToneField>

                      <div
                        className={toneCn(
                          "tone-tabular flex items-center gap-1.5 text-[length:var(--tone-text-sm)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                          passwordMet ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                        )}
                      >
                        <Check
                          className={toneCn(
                            "h-3.5 w-3.5 shrink-0 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                            passwordMet
                              ? "text-[var(--tone-success)]"
                              : "text-[var(--tone-ink-faint)]",
                          )}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span>
                          {passwordMet
                            ? t("setup.passwordRuleMet")
                            : t("setup.passwordRuleProgress", {
                                count: Math.min(password.length, MIN_PASSWORD_LENGTH),
                              })}
                        </span>
                      </div>
                    </div>

                    {setupTokenRequired && (
                      <ToneField
                        htmlFor="setup-token"
                        label={t("setup.tokenLabel")}
                        required
                        invalid={error === t("setup.tokenRequired")}
                      >
                        <ToneInput
                          id="setup-token"
                          type="password"
                          togglePassword
                          value={setupToken}
                          onChange={(e) => {
                            setSetupToken(e.target.value);
                            if (error) setError(null);
                          }}
                          onKeyDown={(e) => {
                            if (isImeEnter(e)) {
                              e.preventDefault();
                              handleStep2Next();
                            }
                          }}
                          placeholder={t("setup.tokenPlaceholder")}
                          className="font-mono"
                        />
                      </ToneField>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-3 pt-1">
                    <ToneButton variant="secondary" size="md" onClick={() => goToStep(1)}>
                      <ArrowLeft
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("common.back")}
                    </ToneButton>

                    <ToneButton variant="primary" size="md" onClick={handleStep2Next}>
                      {t("common.next")}
                      <ArrowRight
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </div>
              )}

              {step === 3 && (
                <div className="space-y-5">
                  <FabricLinkPulse
                    status={linkPulseStatus}
                    provider={linkPulseProvider}
                    latencyMs={linkPulseLatencyMs}
                    discoveredCount={linkPulseDiscoveredCount}
                  />

                  {/* Desktop Local Harness Zero-Cloud-Cost Primary Option */}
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

                  {/* Conditional Silent Auto-Discovery Bar (hidden completely when nothing found) */}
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

                  {/* Curated Provider Group Switcher + All 200+ Trigger */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <ToneSegmentedControl
                        aria-label={t("setup.step.model")}
                        size="sm"
                        options={providerGroupOptions}
                        value={providerGroup}
                        onChange={handleProviderGroupChange}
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

                  {/* Smart Paste API Key / Local Ready */}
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
                          type="password"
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

                    {/* Model Input Row + Inline Fetch Models */}
                    <div className="space-y-1.5">
                      <ToneField htmlFor="setup-provider-model" label={t("setup.provider.model")}>
                        <div className="flex items-center gap-2">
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
                              list="setup-discovered-models"
                            />
                            {modelChoices.length > 0 && (
                              <datalist id="setup-discovered-models">
                                {modelChoices.map((id) => (
                                  <option key={id} value={id} />
                                ))}
                              </datalist>
                            )}
                          </div>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            loading={discoveringModels}
                            aria-label={
                              discoveringModels
                                ? t("fabric.setup.fetchingModels")
                                : t("fabric.setup.fetchModels")
                            }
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
                      {discoveredModelIds.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {discoveredModelIds.slice(0, 6).map((id) => (
                            <ToneButton
                              key={id}
                              variant={providerModel === id ? "secondary" : "ghost"}
                              size="xs"
                              aria-pressed={providerModel === id}
                              onClick={() => {
                                setProviderModel(id);
                                setProbeState({ status: "idle" });
                              }}
                              className="font-mono"
                            >
                              {id}
                            </ToneButton>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Collapsible Advanced: Protocol + Base URL + Live Endpoint Preview */}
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
                              onKeyDown={(e) => {
                                if (isImeEnter(e) && !submitting) {
                                  e.preventDefault();
                                  void handleFinish(false);
                                }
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

                    {/* Inline Probe Status */}
                    {probeState.status === "ok" && (
                      <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-success-ink)]">
                        <ToneStatusIcon tone="success" size={14} block />
                        <span className="tone-tabular">
                          {t("fabric.setup.probeOk", { ms: probeState.latencyMs })}
                        </span>
                      </div>
                    )}
                    {probeState.status === "error" && (
                      <ToneAlert
                        tone="destructive"
                        dismissible
                        onDismiss={() => setProbeState({ status: "idle" })}
                      >
                        {probeState.message}
                      </ToneAlert>
                    )}
                  </div>

                  {/* Footer Actions */}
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
                        aria-label={
                          probing ? t("fabric.setup.testing") : t("fabric.setup.testConnection")
                        }
                        onClick={() => void handleProbeDraft()}
                      >
                        <Radio
                          className="h-4 w-4"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("fabric.setup.testConnection")}
                      </ToneButton>

                      <ToneButton
                        variant="primary"
                        size="md"
                        loading={submitting}
                        aria-label={
                          submitting ? t("setup.initializing") : t("setup.finishAndStart")
                        }
                        onClick={() => void handleFinish(false)}
                      >
                        {t("setup.finishAndStart")}
                      </ToneButton>
                    </div>

                    {setupTokenRequired && (
                      <ToneField
                        htmlFor="setup-token"
                        label={t("setup.tokenLabel")}
                        required
                        invalid={error === t("setup.tokenRequired")}
                      >
                        <ToneInput
                          id="setup-token"
                          type="password"
                          togglePassword
                          value={setupToken}
                          onChange={(e) => {
                            setSetupToken(e.target.value);
                            if (error) setError(null);
                          }}
                          onKeyDown={(e) => {
                            if (isImeEnter(e)) {
                              e.preventDefault();
                              handleStep2Next();
                            }
                          }}
                          placeholder={t("setup.tokenPlaceholder")}
                          className="font-mono"
                        />
                      </ToneField>
                    )}
                  </div>
                </div>
              )}
            </TonePageTransition>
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
