import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Code2,
  Cpu,
  Eye,
  Mic,
  Plus,
  Save,
  Search,
  Server,
  Trash2,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { ProviderLogo } from "@/components/ProviderLogo";
import { RoutingCircuitSvg } from "@/components/fabric-visuals/RoutingCircuitSvg";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import {
  type AliasTodayUsage,
  apiSettingsOps,
  type ProbeAliasResult,
} from "@/lib/api-settings-ops";
import { resolveGatewayErrorMessage } from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { ModelAlias, ModelProvider, RoutingStrategy } from "@/types";

import { RoutingDialogs } from "./settings/routing/RoutingDialogs";
import { RoutingFallbackChainEditor } from "./settings/routing/RoutingFallbackChainEditor";
import { RoutingLimitsSection } from "./settings/routing/RoutingLimitsSection";
import { RoutingProbeResultCallout } from "./settings/routing/RoutingProbeResultCallout";
import {
  type AliasSlotDraft,
  CUSTOM_MODEL_SENTINEL,
  type RoutingSlotListItem,
  STANDARD_SLOTS,
  type SlotStatusTone,
  type StandardSlot,
  buildDraftFromAlias,
  buildRoutingCircuitNodes,
  buildSlotKeys,
  buildUpsertAliasPayload,
  countActiveLimits,
  isDraftDirty,
  isStandardSlot,
  resolveModelsForProvider,
  resolveSlotStatusTone,
  sanitizeCustomAliasKey,
} from "./settings/routing/routing-utils";

export interface SettingsIntelligenceRoutingProps {
  providers: ModelProvider[];
  aliases: ModelAlias[];
  defaultCurrency: string;
  onAliasesChanged: () => Promise<void>;
  onNavigateGateway?: () => void;
}

const SLOT_ICONS: Record<StandardSlot, typeof Cpu> = {
  default: Cpu,
  fast: Zap,
  code: Code2,
  vision: Eye,
  embedding: Search,
  asr: Mic,
  local: Server,
};

function statusRailClass(tone: SlotStatusTone): string {
  switch (tone) {
    case "unsaved":
      return "bg-[var(--tone-warning)]";
    case "configured":
      return "bg-[var(--tone-success)]";
    case "unconfigured":
      return "bg-[var(--tone-border-strong)]";
  }
}

interface RoutingSlotMasterListProps {
  items: ReadonlyArray<RoutingSlotListItem>;
  selectedKey: string;
  onSelect: (aliasKey: string) => void;
  onOpenAddCustom: () => void;
  className?: string;
}

function RoutingSlotMasterList({
  items,
  selectedKey,
  onSelect,
  onOpenAddCustom,
  className,
}: RoutingSlotMasterListProps) {
  const { t } = useI18n();

  const statusLabel = (tone: SlotStatusTone): string => {
    switch (tone) {
      case "unsaved":
        return t("fabric.routing.statusUnsaved");
      case "configured":
        return t("fabric.routing.statusConfigured");
      case "unconfigured":
        return t("fabric.routing.statusUnconfigured");
    }
  };

  return (
    <ToneCard data-routing-master-list="" className={toneCn("min-w-0 flex-col", className)}>
      <div className="divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-t-[var(--tone-radius-lg)]">
        {items.map((item) => {
          const selected = item.key === selectedKey;
          const SlotIcon = SLOT_ICONS[item.key as StandardSlot] ?? Cpu;
          const railLabel = statusLabel(item.status);
          return (
            <ToneListCell
              key={item.key}
              showChevron={false}
              onClick={() => onSelect(item.key)}
              leadingIcon={
                <SlotIcon
                  className={toneCn(
                    "h-4 w-4 shrink-0",
                    selected ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                  )}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
              title={
                <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                  {item.label}
                </span>
              }
              value={
                item.modelSummary ? (
                  <span className="font-mono text-[length:var(--tone-text-xs)]">
                    {item.modelSummary}
                  </span>
                ) : undefined
              }
              trailing={
                <span className="inline-flex shrink-0 items-center gap-1.5">
                  <span
                    title={railLabel}
                    aria-label={railLabel}
                    className={toneCn(
                      "h-3.5 w-[3px] shrink-0 rounded-[var(--tone-radius-pill)]",
                      statusRailClass(item.status),
                    )}
                  />
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)] lg:hidden"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                </span>
              }
              className={toneCn(
                "min-h-[46px] px-3 py-2",
                selected && "bg-[var(--tone-bg-selected)]",
              )}
            />
          );
        })}
      </div>

      <div className="mt-auto border-t border-[var(--tone-border-subtle)] p-2.5">
        <ToneButton variant="secondary" size="sm" className="w-full" onClick={onOpenAddCustom}>
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("fabric.routing.customAliasButton")}
        </ToneButton>
      </div>
    </ToneCard>
  );
}

interface RoutingSlotFocusEditorProps {
  aliasKey: string;
  label: string;
  draft: AliasSlotDraft;
  persisted: ModelAlias | undefined;
  dirty: boolean;
  providers: ModelProvider[];
  providersById: Map<string, ModelProvider>;
  providerOptions: ReadonlyArray<ToneSelectOption>;
  strategyOptions: ReadonlyArray<ToneSelectOption>;
  currencyOptions: ReadonlyArray<ToneSelectOption>;
  modelsForProvider: (providerId: string) => string[];
  customModelActive: boolean;
  limitsOpen: boolean;
  saving: boolean;
  deleting: boolean;
  probingRoute: boolean;
  routeProbeResult: ProbeAliasResult | null;
  todayUsage?: AliasTodayUsage | null;
  onSetCustomModelActive: (active: boolean) => void;
  onToggleLimits: () => void;
  onUpdateDraft: (updater: (prev: AliasSlotDraft) => AliasSlotDraft) => void;
  onProbeRoute: () => void;
  onSave: () => void;
  onDelete: () => void;
  onMobileBack?: () => void;
  className?: string;
}

function RoutingSlotFocusEditor({
  aliasKey,
  label,
  draft,
  persisted,
  dirty,
  providers,
  providersById,
  providerOptions,
  strategyOptions,
  currencyOptions,
  modelsForProvider,
  customModelActive,
  limitsOpen,
  saving,
  deleting,
  probingRoute,
  routeProbeResult,
  todayUsage,
  onSetCustomModelActive,
  onToggleLimits,
  onUpdateDraft,
  onProbeRoute,
  onSave,
  onDelete,
  onMobileBack,
  className,
}: RoutingSlotFocusEditorProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  const SlotIcon = SLOT_ICONS[aliasKey as StandardSlot] ?? Cpu;
  const samples = modelsForProvider(draft.provider_id);
  const modelInSamples = Boolean(draft.upstream_model && samples.includes(draft.upstream_model));
  const isCustomInput =
    samples.length === 0 || customModelActive || (Boolean(draft.upstream_model) && !modelInSamples);

  const modelSelectOptions: ToneSelectOption[] = [
    ...samples.map((m) => ({ value: m, label: m })),
    { value: CUSTOM_MODEL_SENTINEL, label: t("fabric.catalog.custom") },
  ];

  const hasFallback = draft.fallback_chain.length > 0;
  const limitsCount = countActiveLimits(draft);
  const primaryModelLabel = draft.upstream_model.trim();
  const { primaryProvider, primaryCircuitNode, fallbackCircuitNodes } = buildRoutingCircuitNodes(
    draft,
    providers,
    providersById,
  );

  const canDelete = Boolean(persisted) || !isStandardSlot(aliasKey);
  const canSave = dirty && Boolean(draft.provider_id && primaryModelLabel);

  const handleAddFallbackHop = () => {
    const defaultProv = providers[0]?.id ?? "";
    const defaultMod = modelsForProvider(defaultProv)[0] ?? "";
    onUpdateDraft((prev) => ({
      ...prev,
      fallback_chain: [...prev.fallback_chain, { provider_id: defaultProv, model: defaultMod }],
    }));
  };

  return (
    <ToneCard
      data-routing-focus-editor={aliasKey}
      className={toneCn("min-w-0 space-y-5 p-4 sm:p-5", className)}
    >
      {onMobileBack && (
        <div className="-mt-1 flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2.5 lg:hidden">
          <ToneButton
            variant="ghost"
            size="sm"
            className="-ml-2 min-h-[44px] px-2"
            onClick={onMobileBack}
          >
            <ArrowLeft className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {isZh ? "返回路由槽位" : "Back to routing slots"}
          </ToneButton>
        </div>
      )}
      {/* Focused Slot Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {draft.provider_id && providersById.has(draft.provider_id) ? (
            (() => {
              const matched = providersById.get(draft.provider_id)!;
              return (
                <ProviderLogo
                  providerKey={matched.provider_preset || matched.slug}
                  name={matched.name || matched.slug}
                  size={20}
                  variant="duotone"
                />
              );
            })()
          ) : (
            <SlotIcon
              className="h-5 w-5 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          )}
          <h2 className="min-w-0 truncate text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
            {label}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {persisted && (
            <ToneButton variant="secondary" size="sm" loading={probingRoute} onClick={onProbeRoute}>
              <Activity
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "实测链路" : "Probe Route"}
            </ToneButton>
          )}
          <ToneStatefulButton
            variant="primary"
            size="sm"
            locale={toneLocale}
            status={saving ? "loading" : "idle"}
            disabled={!canSave}
            idleIcon={
              <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            idleLabel={t("fabric.routing.saveSlot")}
            loadingLabel={t("fabric.routing.saveSlot")}
            onClick={onSave}
          />
          {canDelete && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={deleting}
              aria-label={t("fabric.routing.deleteAlias")}
              title={t("fabric.routing.deleteAlias")}
              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
              onClick={onDelete}
            >
              <Trash2 className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      </div>

      {/* Signal Circuit Visual Focus (rendered only when primary model is configured) */}
      {primaryCircuitNode && (
        <div className="min-w-0 max-w-full overflow-x-auto">
          <RoutingCircuitSvg
            intentLabel={label}
            primary={primaryCircuitNode}
            fallbacks={fallbackCircuitNodes}
            active={primaryProvider?.enabled !== false}
          />
        </div>
      )}

      {routeProbeResult && <RoutingProbeResultCallout routeProbeResult={routeProbeResult} />}

      {/* Core Mapping: Provider + Model (strictly 2 fields) */}
      <div className="grid gap-3.5 sm:grid-cols-12">
        <ToneField
          controlId={`route-prov-${aliasKey}`}
          label={t("settings.aliases.provider")}
          className="sm:col-span-5"
        >
          <ToneSelect
            id={`route-prov-${aliasKey}`}
            size="sm"
            value={draft.provider_id}
            onValueChange={(val) => {
              const nextModels = modelsForProvider(val);
              onSetCustomModelActive(false);
              onUpdateDraft((prev) => ({
                ...prev,
                provider_id: val,
                upstream_model: nextModels[0] ?? "",
              }));
            }}
            options={providerOptions}
            placeholder={t("settings.aliases.selectProvider")}
            disabled={providers.length === 0}
            aria-label={t("settings.aliases.provider")}
          />
        </ToneField>

        <ToneField
          controlId={isCustomInput ? `route-model-${aliasKey}` : `route-model-sel-${aliasKey}`}
          label={t("settings.aliases.model")}
          className="sm:col-span-7"
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            {samples.length > 0 && (
              <div className={isCustomInput ? "w-full sm:w-36 sm:shrink-0" : "min-w-0 flex-1"}>
                <ToneSelect
                  id={`route-model-sel-${aliasKey}`}
                  size="sm"
                  value={isCustomInput ? CUSTOM_MODEL_SENTINEL : draft.upstream_model}
                  onValueChange={(val) => {
                    if (val === CUSTOM_MODEL_SENTINEL) {
                      onSetCustomModelActive(true);
                    } else {
                      onSetCustomModelActive(false);
                      onUpdateDraft((prev) => ({ ...prev, upstream_model: val }));
                    }
                  }}
                  options={modelSelectOptions}
                  placeholder={t("settings.aliases.modelPlaceholder")}
                  aria-label={t("settings.aliases.model")}
                />
              </div>
            )}
            {isCustomInput && (
              <div className="min-w-0 flex-1">
                <ToneInput
                  id={`route-model-${aliasKey}`}
                  size="sm"
                  value={draft.upstream_model}
                  onChange={(e) =>
                    onUpdateDraft((prev) => ({
                      ...prev,
                      upstream_model: e.target.value,
                    }))
                  }
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.nativeEvent.isComposing &&
                      e.keyCode !== 229 &&
                      canSave
                    ) {
                      e.preventDefault();
                      onSave();
                    }
                  }}
                  placeholder={t("settings.aliases.modelPlaceholder")}
                  className="font-mono"
                />
              </div>
            )}
          </div>
        </ToneField>
      </div>

      <ToneSeparator />

      {/* Progressive Failover Resilience Section */}
      {!hasFallback ? (
        <div>
          <ToneButton
            variant="ghost"
            size="sm"
            disabled={providers.length === 0}
            onClick={handleAddFallbackHop}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("fabric.routing.addFallbackAction")}
          </ToneButton>
        </div>
      ) : (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
              {t("fabric.routing.fallbackChain")}
            </h3>
            <ToneButton
              variant="ghost"
              size="xs"
              disabled={providers.length === 0}
              onClick={handleAddFallbackHop}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("fabric.routing.addFallbackAction")}
            </ToneButton>
          </div>

          <RoutingFallbackChainEditor
            aliasKey={aliasKey}
            fallbackChain={draft.fallback_chain}
            providerOptions={providerOptions}
            modelsForProvider={modelsForProvider}
            canSave={canSave}
            onUpdateDraft={onUpdateDraft}
            onSave={onSave}
          />

          <ToneField
            controlId={`route-strategy-${aliasKey}`}
            label={t("fabric.routing.strategy")}
            className="w-full sm:max-w-xs"
          >
            <ToneSelect
              id={`route-strategy-${aliasKey}`}
              size="sm"
              value={draft.routing_strategy}
              onValueChange={(val) =>
                onUpdateDraft((prev) => ({
                  ...prev,
                  routing_strategy: val as RoutingStrategy,
                }))
              }
              options={strategyOptions}
              aria-label={t("fabric.routing.strategy")}
            />
          </ToneField>
        </div>
      )}

      <ToneSeparator />

      {/* Collapsible Rate Limits & Budget Protection (closed by default) */}
      <ToneCollapsible
        open={limitsOpen}
        onOpenChange={() => onToggleLimits()}
        trigger={
          <span className="tone-tabular">
            {limitsCount > 0
              ? t("fabric.routing.limitsToggleCount", { count: limitsCount })
              : t("fabric.routing.limitsToggle")}
          </span>
        }
      >
        <RoutingLimitsSection
          aliasKey={aliasKey}
          draft={draft}
          currencyOptions={currencyOptions}
          todayUsage={todayUsage}
          onUpdateDraft={onUpdateDraft}
        />
      </ToneCollapsible>
    </ToneCard>
  );
}

export function SettingsIntelligenceRouting({
  providers,
  aliases,
  defaultCurrency,
  onAliasesChanged,
  onNavigateGateway,
}: SettingsIntelligenceRoutingProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  const [selectedSlot, setSelectedSlot] = useState<string>(STANDARD_SLOTS[0]);
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [draftOverrides, setDraftOverrides] = useState<Record<string, AliasSlotDraft>>({});
  const [customSlots, setCustomSlots] = useState<string[]>([]);
  const [customModelMode, setCustomModelMode] = useState<Record<string, boolean>>({});
  const [expandedLimits, setExpandedLimits] = useState<Record<string, boolean>>({});
  const [savingAlias, setSavingAlias] = useState<string | null>(null);
  const [deletingAlias, setDeletingAlias] = useState<string | null>(null);
  const [probingAlias, setProbingAlias] = useState<string | null>(null);
  const [routeProbes, setRouteProbes] = useState<Record<string, ProbeAliasResult>>({});
  const [todayUsageByAlias, setTodayUsageByAlias] = useState<Record<string, AliasTodayUsage>>({});
  const [pendingDeleteAlias, setPendingDeleteAlias] = useState<string | null>(null);
  const [addAliasOpen, setAddAliasOpen] = useState(false);
  const [newAliasName, setNewAliasName] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    apiSettingsOps
      .getUsageSummaryExtended(1)
      .then((res) => {
        if (!active || !Array.isArray(res.by_alias_today)) return;
        const map: Record<string, AliasTodayUsage> = {};
        for (const item of res.by_alias_today) {
          map[item.alias] = item;
        }
        setTodayUsageByAlias(map);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [aliases.length]);

  async function handleProbeSlot(aliasKey: string) {
    if (probingAlias) return;
    setProbingAlias(aliasKey);
    setError(null);
    try {
      const res = await apiSettingsOps.probeGatewayAlias(aliasKey);
      setRouteProbes((prev) => ({ ...prev, [aliasKey]: res }));
      if (res.ok) {
        toneToast.success(
          isZh
            ? `路由「${aliasKey}」实测通过（${res.reachable_count}/${res.total_hops} 跳 · ${res.total_latency_ms}ms）`
            : `Route "${aliasKey}" healthy (${res.reachable_count}/${res.total_hops} hops · ${res.total_latency_ms}ms)`,
        );
      } else {
        toneToast.error(
          isZh ? `路由「${aliasKey}」无可用跳点` : `No reachable hops for route "${aliasKey}"`,
        );
      }
    } catch (err) {
      setError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("gateway.err.PROBE_FAILED")),
      );
    } finally {
      setProbingAlias(null);
    }
  }

  const aliasesByKey = useMemo(() => new Map(aliases.map((a) => [a.alias, a])), [aliases]);
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);

  const slotKeys = useMemo(() => buildSlotKeys(aliases, customSlots), [aliases, customSlots]);

  const effectiveSelectedSlot = useMemo(
    () => (slotKeys.includes(selectedSlot) ? selectedSlot : slotKeys[0]),
    [selectedSlot, slotKeys],
  );

  const getDraft = useCallback(
    (aliasKey: string): AliasSlotDraft =>
      draftOverrides[aliasKey] ??
      buildDraftFromAlias(aliasKey, aliasesByKey.get(aliasKey), defaultCurrency, providers),
    [aliasesByKey, defaultCurrency, draftOverrides, providers],
  );

  const providerOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => providers.map((p) => ({ value: p.id, label: p.name || p.slug })),
    [providers],
  );

  const strategyOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "priority", label: t("fabric.routing.strategy.priority") },
      { value: "failover", label: t("fabric.routing.strategy.failover") },
      { value: "latency", label: t("fabric.routing.strategy.latency") },
      { value: "cost", label: t("fabric.routing.strategy.cost") },
      { value: "round_robin", label: t("fabric.routing.strategy.round_robin") },
    ],
    [t],
  );

  const currencyOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "USD", label: "USD" },
      { value: "CNY", label: "CNY" },
    ],
    [],
  );

  const modelsForProvider = useCallback(
    (providerId: string): string[] => resolveModelsForProvider(providerId, providers),
    [providers],
  );

  const slotLabel = useCallback(
    (key: string): string => {
      switch (key) {
        case "default":
          return t("fabric.routing.slot.default");
        case "fast":
          return t("fabric.routing.slot.fast");
        case "code":
          return t("fabric.routing.slot.code");
        case "vision":
          return t("fabric.routing.slot.vision");
        case "embedding":
          return t("fabric.routing.slot.embedding");
        case "asr":
          return isZh ? "语音转写 (ASR)" : "Speech-to-Text (ASR)";
        case "local":
          return t("fabric.routing.slot.local");
        case "reasoning":
          return t("fabric.routing.slot.reasoning");
        default:
          return key;
      }
    },
    [isZh, t],
  );

  function updateDraft(aliasKey: string, updater: (prev: AliasSlotDraft) => AliasSlotDraft) {
    setDraftOverrides((prev) => {
      const current =
        prev[aliasKey] ??
        buildDraftFromAlias(aliasKey, aliasesByKey.get(aliasKey), defaultCurrency, providers);
      return { ...prev, [aliasKey]: updater(current) };
    });
  }

  async function handleSaveSlot(aliasKey: string) {
    const draft = getDraft(aliasKey);
    if (!draft.provider_id || !draft.upstream_model.trim() || savingAlias) return;

    setSavingAlias(aliasKey);
    setError(null);
    try {
      await api.upsertGatewayAlias(buildUpsertAliasPayload(aliasKey, draft));
      setDraftOverrides((prev) => {
        const next = { ...prev };
        delete next[aliasKey];
        return next;
      });
      toneToast.success(t("settings.aliases.savedToast", { alias: aliasKey }));
      await onAliasesChanged();
    } catch (err) {
      setError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.saveFailed")),
      );
    } finally {
      setSavingAlias(null);
    }
  }

  function handleRequestDeleteSlot(aliasKey: string) {
    const persisted = aliasesByKey.get(aliasKey);
    if (!persisted) {
      setDraftOverrides((prev) => {
        const next = { ...prev };
        delete next[aliasKey];
        return next;
      });
      setCustomSlots((prev) => prev.filter((k) => k !== aliasKey));
      if (!isStandardSlot(aliasKey)) {
        setSelectedSlot(STANDARD_SLOTS[0]);
      }
      return;
    }
    setPendingDeleteAlias(aliasKey);
  }

  async function handleConfirmDeleteSlot() {
    if (!pendingDeleteAlias || deletingAlias) return;
    const aliasKey = pendingDeleteAlias;
    setDeletingAlias(aliasKey);
    setError(null);
    try {
      await api.deleteGatewayAlias(aliasKey);
      setDraftOverrides((prev) => {
        const next = { ...prev };
        delete next[aliasKey];
        return next;
      });
      setCustomSlots((prev) => prev.filter((k) => k !== aliasKey));
      if (!isStandardSlot(aliasKey)) {
        setSelectedSlot(STANDARD_SLOTS[0]);
      }
      setPendingDeleteAlias(null);
      toneToast.success(t("fabric.routing.deletedToast", { alias: aliasKey }));
      await onAliasesChanged();
    } catch (err) {
      const msg = resolveGatewayErrorMessage(
        err,
        t as (k: string) => string,
        t("settings.deleteFailed"),
      );
      setError(msg);
      toneToast.error(msg);
      setPendingDeleteAlias(null);
    } finally {
      setDeletingAlias(null);
    }
  }

  const sanitizedNewAlias = sanitizeCustomAliasKey(newAliasName);

  function handleAddCustomAlias() {
    if (!sanitizedNewAlias) return;
    if (!slotKeys.includes(sanitizedNewAlias)) {
      setCustomSlots((prev) => [...prev, sanitizedNewAlias]);
    }
    setSelectedSlot(sanitizedNewAlias);
    setMobileView("detail");
    setNewAliasName("");
    setAddAliasOpen(false);
  }

  const masterListItems = useMemo<RoutingSlotListItem[]>(
    () =>
      slotKeys.map((aliasKey) => {
        const persisted = aliasesByKey.get(aliasKey);
        const draft = getDraft(aliasKey);
        const dirty = isDraftDirty(draft, persisted, defaultCurrency, providers);
        return {
          key: aliasKey,
          label: slotLabel(aliasKey),
          modelSummary: draft.upstream_model.trim(),
          status: resolveSlotStatusTone(dirty, persisted),
        };
      }),
    [aliasesByKey, defaultCurrency, getDraft, providers, slotKeys, slotLabel],
  );

  const activeDraft = getDraft(effectiveSelectedSlot);
  const activePersisted = aliasesByKey.get(effectiveSelectedSlot);
  const activeDirty = isDraftDirty(activeDraft, activePersisted, defaultCurrency, providers);

  return (
    <div className="min-w-0 space-y-4">
      {error && (
        <ToneAlert
          tone="destructive"
          title={isZh ? "路由配置加载或保存失败" : "Routing Operation Failed"}
          dismissible
          onDismiss={() => setError(null)}
        >
          {error}
        </ToneAlert>
      )}

      {providers.length === 0 && (
        <ToneCallout
          tone="info"
          title={null}
          action={
            onNavigateGateway ? (
              <ToneButton variant="secondary" size="xs" onClick={onNavigateGateway}>
                {isZh ? "前往模型网关配置" : "Go to Model Gateway"}
                <ArrowUpRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            ) : undefined
          }
          locale={toneLocale}
        >
          {t("settings.aliases.needProvider")}
        </ToneCallout>
      )}

      <div className="grid min-w-0 gap-4 lg:grid-cols-[260px_minmax(0,1fr)] lg:items-start">
        {/* Left Master List: Overview & Focus Switcher Only */}
        <RoutingSlotMasterList
          items={masterListItems}
          selectedKey={effectiveSelectedSlot}
          onSelect={(key) => {
            setSelectedSlot(key);
            setMobileView("detail");
          }}
          onOpenAddCustom={() => {
            setNewAliasName("");
            setAddAliasOpen(true);
          }}
          className={mobileView === "detail" ? "hidden lg:flex" : "flex"}
        />

        {/* Right Single-Focus Editor: Strictly One Active Slot */}
        <ToneTransitionPanel
          activeKey={effectiveSelectedSlot}
          direction={0}
          className={mobileView === "list" ? "hidden min-w-0 lg:block" : "block min-w-0"}
        >
          <RoutingSlotFocusEditor
            aliasKey={effectiveSelectedSlot}
            label={slotLabel(effectiveSelectedSlot)}
            draft={activeDraft}
            persisted={activePersisted}
            dirty={activeDirty}
            providers={providers}
            providersById={providersById}
            providerOptions={providerOptions}
            strategyOptions={strategyOptions}
            currencyOptions={currencyOptions}
            modelsForProvider={modelsForProvider}
            customModelActive={Boolean(customModelMode[effectiveSelectedSlot])}
            limitsOpen={Boolean(expandedLimits[effectiveSelectedSlot])}
            saving={savingAlias === effectiveSelectedSlot}
            deleting={deletingAlias === effectiveSelectedSlot}
            probingRoute={probingAlias === effectiveSelectedSlot}
            routeProbeResult={routeProbes[effectiveSelectedSlot] ?? null}
            todayUsage={todayUsageByAlias[effectiveSelectedSlot] ?? null}
            onSetCustomModelActive={(active) =>
              setCustomModelMode((prev) => ({ ...prev, [effectiveSelectedSlot]: active }))
            }
            onToggleLimits={() =>
              setExpandedLimits((prev) => ({
                ...prev,
                [effectiveSelectedSlot]: !prev[effectiveSelectedSlot],
              }))
            }
            onUpdateDraft={(updater) => updateDraft(effectiveSelectedSlot, updater)}
            onProbeRoute={() => void handleProbeSlot(effectiveSelectedSlot)}
            onSave={() => void handleSaveSlot(effectiveSelectedSlot)}
            onDelete={() => handleRequestDeleteSlot(effectiveSelectedSlot)}
            onMobileBack={() => setMobileView("list")}
          />
        </ToneTransitionPanel>
      </div>

      <RoutingDialogs
        addAliasOpen={addAliasOpen}
        newAliasName={newAliasName}
        sanitizedNewAlias={sanitizedNewAlias}
        onNewAliasNameChange={setNewAliasName}
        onCloseAddAlias={() => setAddAliasOpen(false)}
        onConfirmAddAlias={handleAddCustomAlias}
        pendingDeleteAlias={pendingDeleteAlias}
        deletingAlias={deletingAlias}
        slotLabel={slotLabel}
        onCloseDeleteAlias={() => {
          if (!deletingAlias) setPendingDeleteAlias(null);
        }}
        onConfirmDeleteAlias={() => void handleConfirmDeleteSlot()}
      />
    </div>
  );
}
