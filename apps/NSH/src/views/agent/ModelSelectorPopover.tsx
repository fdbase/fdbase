/**
 * ModelSelectorPopover — ZCode-grade direction-aware native `<Popover placement="top">`
 * provider-grouped, searchable model & engine selector shared by `ChatStreamPane` & `BotsStreamPane` (ZC-15):
 * - Native `<Popover placement="top">` with `directionalPopupClasses` + `onPosition` flip sync (0px layout jump)
 * - Fill-only search field (`bg-tint-field`, zero stacked border) with split `rawQuery` / `filterQuery` for clean CJK IME
 * - Keyboard navigation (`↑`/`↓`/`Enter`, `Esc` via `EscapeDismissStack` layer 2, `Ctrl+T` effort cycle)
 * - Effort stepped slider, Pinned favorites (`star`/`star-filled`), `usageLimits` subtle hint
 * - Space-scoped model/effort persistence with deleted-model self-heal & bottom "Manage Model Providers" link
 * - Exact composer focus & selection restoration on close
 *
 * Strict invariants:
 * - Zero `onPress` on `<Popover>` trigger (`nsh-no-popover-trigger-onpress`).
 * - Zero Emoji, minimum `text-xs` (>=12px), fill-only inputs, full zh/en bilingual copy.
 */
import {
  cleanup,
  computed,
  effect,
  type JSX,
  keymap,
  type Placement,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, Input, Popover } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { registerEscapeDismiss } from "../../lib/shortcuts";
import { appearanceMode, navigate } from "../../lib/store";
import type {
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
  UsageLimitInfo,
} from "../../lib/types";
import {
  directionalPopupClasses,
  EngineIcon,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneIcon,
  ToneScrollFade,
  ToneSlider,
} from "../../ui";
import { formatHarnessAgentName, resolveAgentEngineIconId } from "./agentState";
import {
  readPinnedModelIds,
  readSpaceModelPref,
  resolveSelfHealedSpaceModel,
  togglePinnedModelId,
  writePinnedModelIds,
  writeSpaceModelPref,
} from "./composerDraftStore";
import {
  formatCompactTokens,
  groupGatewayModels,
} from "./zcodeChatModel";

export {
  readPinnedModelIds,
  readSpaceModelPref,
  resolveSelfHealedSpaceModel,
  togglePinnedModelId,
  writePinnedModelIds,
  writeSpaceModelPref,
};

export interface ModelSelectorPopoverProps {
  models: GatewayModelItem[];
  selectedModelId: string | null;
  recentModelIds?: string[];
  pinnedModelIds?: string[];
  harnesses?: HarnessAgentInfo[];
  selectedEngineId?: string;
  showSpaceDefault?: boolean;
  /** Optional current Space ID for automatic Space-scoped model/effort persistence. */
  spaceId?: string;
  /** Optional supported effort levels for the inline stepped Effort slider. */
  supportedEffortLevels?: readonly ReasoningEffortLevel[];
  reasoningEffort?: ReasoningEffortLevel;
  onSelectEffort?: (level: ReasoningEffortLevel) => void;
  onCycleEffort?: () => void;
  /** Optional local/gateway usage limit snapshots for subtle rate-limit hint. */
  usageLimits?: readonly UsageLimitInfo[];
  onTogglePinModel?: (modelId: string) => void;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  /** Native `<Popover>` controlled open state (when `trigger` is provided). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Trigger element for native `<Popover placement="top">`. Must NOT have `onPress`. */
  trigger?: JSX.Element;
  onClose: () => void;
  onCloseRestoreFocus?: () => void;
  testID?: string;
  testIDPrefix?: string;
}

type FlatNavEntry =
  | { key: string; kind: "space" }
  | { key: string; kind: "harness"; agent: HarnessAgentInfo }
  | { key: string; kind: "model"; model: GatewayModelItem };

function effortDisplayName(level: ReasoningEffortLevel): string {
  switch (level) {
    case "off":
      return t("agent.effort.off");
    case "low":
      return t("agent.effort.low");
    case "medium":
      return t("agent.effort.medium");
    case "high":
      return t("agent.effort.high");
    case "auto":
      return t("agent.effort.auto");
  }
}

function resolveUsageHintSummary(
  limits: readonly UsageLimitInfo[] | undefined,
  isZh: boolean,
): { text: string; tone: "neutral" | "warning" | "danger" } | null {
  if (!limits || limits.length === 0) return null;
  let highest: UsageLimitInfo | null = null;
  let highestPct = -1;
  for (const item of limits) {
    if (item.available === false) continue;
    const pct =
      typeof item.utilizationPct === "number" && Number.isFinite(item.utilizationPct)
        ? item.utilizationPct
        : item.limitTokens && item.limitTokens > 0
          ? Math.round((item.usedTokens / item.limitTokens) * 100)
          : null;
    if (pct !== null && pct > highestPct) {
      highestPct = pct;
      highest = item;
    }
  }
  if (!highest || highestPct < 0) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(highestPct)));
  const tone: "neutral" | "warning" | "danger" =
    clamped >= 90 ? "danger" : clamped >= 75 ? "warning" : "neutral";
  const label = highest.windowLabel
    ? `${highest.provider} (${highest.windowLabel})`
    : highest.provider;
  return {
    text: isZh ? `额度 ${label} · ${clamped}%` : `Quota ${label} · ${clamped}%`,
    tone,
  };
}

function ModelOptionRow(props: {
  model: GatewayModelItem;
  selected: boolean;
  highlighted: boolean;
  pinned: boolean;
  testID: string;
  pinTestID: string;
  onPress: () => void;
  onTogglePin: () => void;
}): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const ctxLabel = () =>
    props.model.context_window > 0 ? formatCompactTokens(props.model.context_window) : "";

  return (
    <View
      style={resolveMotionStyle(MOTION.hover)}
      class={`w-full rounded-[8px] flex-row items-center gap-1 pr-1 ${
        props.selected || props.highlighted
          ? "bg-tint-strong"
          : "bg-transparent hover:bg-tint-field"
      }`}
    >
      <Button
        testID={props.testID}
        selected={props.selected}
        onPress={props.onPress}
        class="flex-1 min-w-0 px-2.5 py-1.5 flex-row items-center justify-between gap-2 bg-transparent focus-visible:outline-2 focus-visible:outline-ring rounded-[8px]"
      >
        <View class="flex-1 min-w-0 gap-0.5 items-start">
          <View class="flex-row items-center gap-1.5 max-w-full">
            <Text class="text-sm font-medium text-foreground truncate">
              {props.model.display_name || props.model.id}
            </Text>
            <If when={props.model.is_default}>
              <ToneBadge label={t("agent.model.defaultBadge")} tone="accent" />
            </If>
          </View>

          <View class="flex-row items-center gap-1 flex-wrap">
            <If when={props.model.capabilities?.thinking}>
              <View style={G2} class="px-1.5 py-0.5 rounded-[5px] bg-tint-field">
                <Text class="text-xs text-ink-secondary">{t("agent.model.capThinking")}</Text>
              </View>
            </If>
            <If when={props.model.capabilities?.vision}>
              <View style={G2} class="px-1.5 py-0.5 rounded-[5px] bg-tint-field">
                <Text class="text-xs text-ink-secondary">{t("agent.model.capVision")}</Text>
              </View>
            </If>
            <If when={props.model.capabilities?.tool_use}>
              <View style={G2} class="px-1.5 py-0.5 rounded-[5px] bg-tint-field">
                <Text class="text-xs text-ink-secondary">{t("agent.model.capTools")}</Text>
              </View>
            </If>
            <If when={Boolean(ctxLabel())}>
              <Text class="text-xs text-ink-tertiary tabular-nums px-0.5">
                {ctxLabel()}
              </Text>
            </If>
          </View>
        </View>

        <If when={props.selected}>
          <ToneIcon name="check" size={14} class="tint-foreground shrink-0" />
        </If>
      </Button>

      <Button
        testID={props.pinTestID}
        accessibilityLabel={
          props.pinned
            ? isZh()
              ? "取消收藏模型"
              : "Unpin model"
            : isZh()
              ? "收藏模型"
              : "Pin model"
        }
        style={resolveMotionStyle(MOTION.press)}
        onPress={props.onTogglePin}
        class="w-6 h-6 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] shrink-0"
      >
        <ToneIcon
          name={props.pinned ? "star-filled" : "star"}
          size={12}
          class={props.pinned ? "tint-foreground" : "tint-ink-tertiary"}
        />
      </Button>
    </View>
  );
}

export function ModelSelectorPopover(props: ModelSelectorPopoverProps): JSX.Element {
  // Split rawQuery / filterQuery so CJK IME pre-edit never drops or stutters filtering (ZC-15)
  const rawQuery = signal("");
  const filterQuery = signal("");
  const searchComposing = signal(false);
  const activeIdx = signal(0);
  const popupPlacement = signal<Placement>("top");
  const localPinnedIds = signal<string[]>([]);

  let hydratedPins = false;
  if (!props.pinnedModelIds && !hydratedPins) {
    hydratedPins = true;
    void readPinnedModelIds().then((ids) => {
      if (ids.length > 0) localPinnedIds.set(ids);
    });
  }

  const prefix = () => props.testIDPrefix ?? "composer";
  const isZh = () => resolvedLocale() === "zh-CN";
  const isPopoverMode = () => Boolean(props.trigger);
  const isOpen = () => (props.open !== undefined ? props.open : true);

  const effectivePinnedIds = computed<string[]>(() =>
    props.pinnedModelIds ? [...props.pinnedModelIds] : localPinnedIds(),
  );

  const pinnedSet = computed<Set<string>>(() => new Set(effectivePinnedIds()));

  const handleTogglePin = (modelId: string) => {
    if (props.onTogglePinModel) {
      props.onTogglePinModel(modelId);
      return;
    }
    const next = togglePinnedModelId(localPinnedIds(), modelId);
    localPinnedIds.set(next);
    void writePinnedModelIds(next);
  };

  const resetSearch = () => {
    rawQuery.set("");
    filterQuery.set("");
    searchComposing.set(false);
    activeIdx.set(0);
  };

  const closeAndRestore = () => {
    resetSearch();
    props.onOpenChange?.(false);
    props.onClose();
    props.onCloseRestoreFocus?.();
  };

  const persistSpaceSelection = (patch: {
    modelId?: string | null;
    engineId?: string | null;
    effort?: ReasoningEffortLevel | null;
  }) => {
    const sid = props.spaceId?.trim();
    if (!sid) return;
    void writeSpaceModelPref(sid, patch);
  };

  const selectModelAndClose = (model: GatewayModelItem) => {
    props.onSelectModel(model);
    persistSpaceSelection({ modelId: model.id, engineId: "space:default" });
    closeAndRestore();
  };

  const selectEngineAndClose = (engineId: string) => {
    props.onSelectEngine?.(engineId);
    persistSpaceSelection({
      engineId,
      ...(engineId.startsWith("harness:") ? {} : { modelId: props.selectedModelId }),
    });
    closeAndRestore();
  };

  const filteredHarnesses = computed<HarnessAgentInfo[]>(() => {
    const list = props.harnesses ?? [];
    const q = filterQuery().trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (h) =>
        formatHarnessAgentName(h).toLowerCase().includes(q) ||
        h.name.toLowerCase().includes(q) ||
        h.id.toLowerCase().includes(q),
    );
  });

  const showSpaceRow = computed<boolean>(() => {
    if (!props.showSpaceDefault) return false;
    const q = filterQuery().trim().toLowerCase();
    if (!q) return true;
    return t("agent.spaceModel").toLowerCase().includes(q) || "default".includes(q);
  });

  const groupedModels = computed(() =>
    groupGatewayModels(props.models, filterQuery(), props.recentModelIds ?? []),
  );

  const pinnedModels = computed<GatewayModelItem[]>(() => {
    const q = filterQuery().trim();
    if (q) return [];
    const byId = new Map(props.models.map((m) => [m.id, m]));
    const out: GatewayModelItem[] = [];
    for (const id of effectivePinnedIds()) {
      const hit = byId.get(id);
      if (hit) out.push(hit);
    }
    return out;
  });

  const flatEntries = computed<FlatNavEntry[]>(() => {
    const out: FlatNavEntry[] = [];
    if (showSpaceRow()) {
      out.push({ key: "space:default", kind: "space" });
    }
    for (const agent of filteredHarnesses()) {
      out.push({ key: `harness:${agent.id}`, kind: "harness", agent });
    }
    for (const m of pinnedModels()) {
      out.push({ key: `pinned:${m.id}`, kind: "model", model: m });
    }
    for (const m of groupedModels().recent) {
      out.push({ key: `recent:${m.id}`, kind: "model", model: m });
    }
    for (const g of groupedModels().groups) {
      for (const m of g.models) {
        out.push({ key: `group:${g.providerId}:${m.id}`, kind: "model", model: m });
      }
    }
    return out;
  });

  const activeEntryKey = computed<string | null>(() => {
    const list = flatEntries();
    if (list.length === 0) return null;
    const idx = Math.max(0, Math.min(activeIdx(), list.length - 1));
    return list[idx]?.key ?? null;
  });

  const hasAnyResults = computed<boolean>(() => flatEntries().length > 0);

  const isLocalHarnessActive = () =>
    Boolean(props.selectedEngineId && props.selectedEngineId.startsWith("harness:"));

  const usageHint = computed(() => resolveUsageHintSummary(props.usageLimits, isZh()));

  // Register in EscapeDismissStack layer 2
  const unregisterEsc = registerEscapeDismiss(
    2,
    () => {
      if (!isOpen()) return false;
      closeAndRestore();
      return true;
    },
    `${prefix()}-model-selector-popover`,
  );

  cleanup(() => {
    unregisterEsc();
  });

  // Keyboard navigation (`↑`/`↓`/`Enter`, `Ctrl+T` effort cycle) ONLY while open (single keymap.bind registration)
  effect(() => {
    if (!isOpen()) return;
    let unbind: (() => void) | null = null;
    try {
      unbind = keymap.bind(
        {
          down: () => {
            const len = flatEntries().length;
            if (len > 0) activeIdx.update((i) => (i + 1) % len);
          },
          up: () => {
            const len = flatEntries().length;
            if (len > 0) activeIdx.update((i) => (i - 1 + len) % len);
          },
          enter: () => {
            if (searchComposing()) return;
            const list = flatEntries();
            if (list.length === 0) return;
            const idx = Math.max(0, Math.min(activeIdx(), list.length - 1));
            const picked = list[idx];
            if (!picked) return;
            if (picked.kind === "space") {
              selectEngineAndClose("space:default");
            } else if (picked.kind === "harness") {
              selectEngineAndClose(`harness:${picked.agent.id}`);
            } else {
              selectModelAndClose(picked.model);
            }
          },
          "ctrl+t": () => {
            if (props.onCycleEffort) {
              props.onCycleEffort();
            }
          },
        },
        { when: "always" },
      );
    } catch {
      // Ignore platform-reserved combos cleanly.
    }

    return () => {
      unbind?.();
    };
  });

  const effortLevels = () => props.supportedEffortLevels ?? [];
  const effortSliderIndex = () => {
    const levels = effortLevels();
    if (levels.length === 0) return 0;
    const idx = levels.indexOf(props.reasoningEffort ?? "medium");
    return idx >= 0 ? idx : 0;
  };

  const handleEffortChange = (nextIdx: number) => {
    const levels = effortLevels();
    const picked = levels[nextIdx];
    if (!picked) return;
    if (props.onSelectEffort) {
      props.onSelectEffort(picked);
      persistSpaceSelection({ effort: picked });
    } else if (props.onCycleEffort) {
      props.onCycleEffort();
    }
  };

  const openManageProviders = () => {
    closeAndRestore();
    navigate("settings", { settingsSection: "ai" });
  };

  const resolvedAppearance = (): "light" | "dark" =>
    appearanceMode() === "dark" ? "dark" : "light";

  const renderPanelContent = () => (
    <View
      testID={props.testID ?? `${prefix()}-model-picker`}
      class="w-full gap-1.5"
    >
      {/* Fill-only Search Bar (zero border stacking, CJK IME split query) */}
      <View
        style={G2}
        class="h-8 px-2.5 rounded-[8px] bg-tint-field flex-row items-center gap-1.5"
      >
        <ToneIcon name="search" size={13} class="tint-ink-tertiary shrink-0" />
        <Input
          value={rawQuery()}
          placeholder={t("agent.model.searchPlaceholder")}
          accessibilityLabel={t("agent.model.searchPlaceholder")}
          testID={`${prefix()}-model-search`}
          autoCorrect={false}
          spellCheck={false}
          class="flex-1 text-xs text-foreground placeholder:text-ink-tertiary bg-transparent"
          onCompositionChange={({ composing }) => {
            searchComposing.set(composing);
            if (!composing) {
              filterQuery.set(rawQuery());
              activeIdx.set(0);
            }
          }}
          onChange={({ value }) => {
            rawQuery.set(value);
            if (!searchComposing()) {
              filterQuery.set(value);
              activeIdx.set(0);
            }
          }}
        />
        <If when={rawQuery().length > 0}>
          <Button
            testID={`${prefix()}-model-search-clear`}
            accessibilityLabel={t("common.clear")}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => {
              rawQuery.set("");
              filterQuery.set("");
              activeIdx.set(0);
            }}
            class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
          >
            <ToneIcon name="x" size={10} class="tint-ink-secondary" />
          </Button>
        </If>
      </View>

      {/* Optional Subtle Usage Limit Hint */}
      <If when={Boolean(usageHint())}>
        <View
          testID={`${prefix()}-model-usage-hint`}
          style={G2}
          class="px-2.5 py-1 rounded-[8px] bg-tint-field flex-row items-center gap-1.5"
        >
          <ToneIcon
            name="clock"
            size={12}
            class={
              usageHint()?.tone === "danger"
                ? "tint-destructive shrink-0"
                : usageHint()?.tone === "warning"
                  ? "tint-attention shrink-0"
                  : "tint-ink-tertiary shrink-0"
            }
          />
          <Text
            class={`text-xs tabular-nums truncate flex-1 ${
              usageHint()?.tone === "danger"
                ? "text-destructive"
                : usageHint()?.tone === "warning"
                  ? "text-attention"
                  : "text-ink-secondary"
            }`}
          >
            {usageHint()?.text ?? ""}
          </Text>
        </View>
      </If>

      {/* Scrollable Provider-Grouped Model & Engine List */}
      <View class="relative">
        <Scroll class="max-h-[264px]" contentClass="gap-2 py-0.5">
          <If
            when={hasAnyResults()}
            else={
              <View class="px-2.5 py-4 items-center gap-2">
                <Text class="text-xs text-ink-tertiary">{t("agent.model.empty")}</Text>
                <Button
                  testID={`${prefix()}-empty-manage-providers-btn`}
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={openManageProviders}
                  class="px-2.5 py-1 rounded-[8px] bg-tint-field hover:bg-tint-strong"
                >
                  <Text class="text-xs font-medium text-foreground">
                    {isZh() ? "配置模型供应商" : "Configure Model Providers"}
                  </Text>
                </Button>
              </View>
            }
          >
            {/* Space Default & Local Harnesses */}
            <If when={showSpaceRow() || filteredHarnesses().length > 0}>
              <View class="gap-0.5">
                <If when={filteredHarnesses().length > 0}>
                  <View class="px-2 py-0.5">
                    <Text class="text-xs font-medium text-ink-tertiary">
                      {t("agent.model.harnessesGroup")}
                    </Text>
                  </View>
                </If>

                <If when={showSpaceRow()}>
                  <Button
                    testID="engine-opt-space"
                    style={resolveMotionStyle(MOTION.hover)}
                    onPress={() => selectEngineAndClose("space:default")}
                    class={`px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                      (props.selectedEngineId === "space:default" && !props.selectedModelId) ||
                      activeEntryKey() === "space:default"
                        ? "bg-tint-strong"
                        : "bg-transparent hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <EngineIcon engineId="space:default" size={15} />
                      <Text class="text-sm font-medium text-foreground truncate">
                        {t("agent.spaceModel")}
                      </Text>
                    </View>
                    <If when={props.selectedEngineId === "space:default" && !props.selectedModelId}>
                      <ToneIcon name="check" size={14} class="tint-foreground shrink-0" />
                    </If>
                  </Button>
                </If>

                <Each of={filteredHarnesses()} key={(h) => h.id}>
                  {(agent) => {
                    const key = () => `harness:${agent().id}`;
                    return (
                      <Button
                        testID={`engine-opt-${agent().id}`}
                        style={resolveMotionStyle(MOTION.hover)}
                        onPress={() => selectEngineAndClose(key())}
                        class={`px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                          props.selectedEngineId === key() || activeEntryKey() === key()
                            ? "bg-tint-strong"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <View class="flex-row items-center gap-2 flex-1 min-w-0">
                          <EngineIcon engineId={resolveAgentEngineIconId(agent().id)} size={15} />
                          <Text class="text-sm font-medium text-foreground truncate">
                            {formatHarnessAgentName(agent())}
                          </Text>
                        </View>
                        <If when={props.selectedEngineId === key()}>
                          <ToneIcon name="check" size={14} class="tint-foreground shrink-0" />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>

            {/* Pinned Favorite Models Section */}
            <If when={pinnedModels().length > 0}>
              <View class="gap-0.5">
                <View class="px-2 py-0.5">
                  <Text class="text-xs font-medium text-ink-tertiary">
                    {isZh() ? "已收藏" : "Pinned"}
                  </Text>
                </View>
                <Each of={pinnedModels()} key={(m) => `pinned:${m.id}`}>
                  {(model) => (
                    <ModelOptionRow
                      model={model()}
                      selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                      highlighted={activeEntryKey() === `pinned:${model().id}`}
                      pinned={true}
                      testID={`${prefix()}-model-pinned-${model().id}`}
                      pinTestID={`${prefix()}-model-pin-pinned-${model().id}`}
                      onPress={() => selectModelAndClose(model())}
                      onTogglePin={() => handleTogglePin(model().id)}
                    />
                  )}
                </Each>
              </View>
            </If>

            {/* Recent Models Section */}
            <If when={groupedModels().recent.length > 0}>
              <View class="gap-0.5">
                <View class="px-2 py-0.5">
                  <Text class="text-xs font-medium text-ink-tertiary">
                    {t("agent.model.recent")}
                  </Text>
                </View>
                <Each of={groupedModels().recent} key={(m) => `recent:${m.id}`}>
                  {(model) => (
                    <ModelOptionRow
                      model={model()}
                      selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                      highlighted={activeEntryKey() === `recent:${model().id}`}
                      pinned={pinnedSet().has(model().id)}
                      testID={`${prefix()}-model-recent-${model().id}`}
                      pinTestID={`${prefix()}-model-pin-recent-${model().id}`}
                      onPress={() => selectModelAndClose(model())}
                      onTogglePin={() => handleTogglePin(model().id)}
                    />
                  )}
                </Each>
              </View>
            </If>

            {/* Provider-Grouped Gateway Models */}
            <Each of={groupedModels().groups} key={(g) => g.providerId}>
              {(group) => (
                <View class="gap-0.5">
                  <View class="px-2 py-0.5 flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-ink-tertiary truncate">
                      {group().providerName}
                    </Text>
                    <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                      {String(group().models.length)}
                    </Text>
                  </View>

                  <Each of={group().models} key={(m) => m.id}>
                    {(model) => (
                      <ModelOptionRow
                        model={model()}
                        selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                        highlighted={activeEntryKey() === `group:${group().providerId}:${model().id}`}
                        pinned={pinnedSet().has(model().id)}
                        testID={`${prefix()}-model-opt-${model().id}`}
                        pinTestID={`${prefix()}-model-pin-${model().id}`}
                        onPress={() => selectModelAndClose(model())}
                        onTogglePin={() => handleTogglePin(model().id)}
                      />
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </If>
        </Scroll>

        <If when={flatEntries().length > 6}>
          <ToneScrollFade
            showTop={false}
            showBottom={true}
            height={18}
            surface="popover"
            appearance={resolvedAppearance()}
          />
        </If>
      </View>

      {/* Inline Effort Stepped Slider (when model supports reasoning effort) */}
      <If when={effortLevels().length > 1}>
        <View
          testID={`${prefix()}-model-effort-section`}
          class="border-t border-border pt-2 px-1.5 gap-1.5"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <ToneIcon name="brain" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs font-medium text-ink-secondary">
                {t("agent.effort.label")}
              </Text>
            </View>
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              {`${effortDisplayName(props.reasoningEffort ?? effortLevels()[0])} · ⌃T`}
            </Text>
          </View>
          <ToneSlider
            value={effortSliderIndex()}
            min={0}
            max={Math.max(1, effortLevels().length - 1)}
            step={1}
            accessibilityLabel={t("agent.effort.label")}
            testID={`${prefix()}-model-effort-slider`}
            onChange={handleEffortChange}
          />
        </View>
      </If>

      {/* Footer: Direct entry to Manage Model Providers */}
      <View class="border-t border-border pt-1.5 mt-0.5">
        <Button
          testID={`${prefix()}-manage-ai-btn`}
          accessibilityLabel={
            isZh() ? "管理模型供应商" : "Manage Model Providers"
          }
          style={resolveMotionStyle(MOTION.hover)}
          onPress={openManageProviders}
          class="w-full px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 bg-transparent hover:bg-tint-field"
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="settings" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs font-medium text-ink-secondary truncate">
              {isZh() ? "管理模型供应商" : "Manage Model Providers"}
            </Text>
          </View>
          <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
        </Button>
      </View>
    </View>
  );

  const dirClasses = () => directionalPopupClasses(popupPlacement());

  return (
    <If
      when={isPopoverMode()}
      else={
        <View
          style={resolveMotionStyle(MOTION.popover)}
          class="w-[336px] self-start rounded-[14px] bg-panel border border-outline shadow-tone-m p-2"
        >
          {renderPanelContent()}
        </View>
      }
    >
      <Popover
        open={isOpen()}
        placement="top"
        align="start"
        offset={8}
        closeOnEscape={true}
        closeOnPressOutside={true}
        popupStyle={resolveMotionStyle(MOTION.popover)}
        popupStartingClass={dirClasses().startingClass}
        popupEndingClass={dirClasses().endingClass}
        popupClass="w-[336px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-2"
        onPosition={({ placement }) => popupPlacement.set(placement)}
        onOpenChange={({ open }) => {
          const prev = isOpen();
          props.onOpenChange?.(open);
          if (prev && !open) {
            resetSearch();
            props.onClose();
            props.onCloseRestoreFocus?.();
          }
        }}
        trigger={props.trigger}
      >
        <If when={isOpen()}>{renderPanelContent()}</If>
      </Popover>
    </If>
  );
}
