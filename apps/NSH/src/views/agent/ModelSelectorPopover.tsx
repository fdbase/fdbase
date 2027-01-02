/**
 * ModelSelectorPopover — Unified Single Executor Chip popover (ADR-0008 §5) for
 * cloud models, local CLI harnesses, reasoning effort, and approval mode.
 */
import { computed, effect, type JSX, keymap, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { navigate } from "../../lib/store";
import type {
  ExecutionPermissionMode,
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
} from "../../lib/types";
import {
  EngineIcon, G2, MOTION, ProviderBrandIcon, resolveModelIconKey, resolveMotionStyle, ToneBadge, ToneIcon,
  TonePopover, TonePopoverContent, ToneSlider,
} from "../../ui";
import { formatHarnessAgentName, resolveAgentEngineIconId } from "./agentState";
import {
  composerLocaleText, getCachedPinnedModelIds, getCachedRecentModelIds,
  loadPinnedModelIds, loadRecentModelIds, recordRecentModelId, togglePinnedModelId,
} from "./composerDraftStore";
import { ExecutorModeStrip } from "./ExecutorModeStrip";
import { formatCompactTokens, groupGatewayModels } from "./zcodeChatModel";

export interface ModelSelectorPopoverProps {
  models: GatewayModelItem[];
  selectedModelId: string | null;
  recentModelIds?: string[];
  pinnedModelIds?: string[];
  harnesses?: HarnessAgentInfo[];
  selectedEngineId?: string;
  showSpaceDefault?: boolean;
  runningMode?: string | null;
  targetMode?: string | null;
  modeWaits?: boolean;
  /** Controlled open state when rendered as a native `<TonePopover>` with `trigger`. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** When provided, wraps the selector inside a direction-aware native `<TonePopover>`. */
  trigger?: JSX.Element;
  supportedEffortLevels?: ReasoningEffortLevel[];
  reasoningEffort?: ReasoningEffortLevel;
  permissionMode?: ExecutionPermissionMode;
  onPermissionModeChange?: (mode: ExecutionPermissionMode) => void;
  workspaceHint?: string | null;
  onSelectEffort?: (level: ReasoningEffortLevel) => void;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  onStopAndApplyMode?: () => void;
  onKeepRunningMode?: () => void;
  onTogglePinModel?: (modelId: string) => void;
  onOpenProviderSettings?: () => void;
  usageHint?: string | null;
  onClose: () => void;
  testID?: string;
  testIDPrefix?: string;
}

type FlatSelectableItem =
  | { kind: "space"; key: string }
  | { kind: "harness"; key: string; agent: HarnessAgentInfo }
  | { kind: "model"; key: string; model: GatewayModelItem };

function effortLevelLabel(level: ReasoningEffortLevel): string {
  if (level === "off") return t("agent.effort.off");
  if (level === "low") return t("agent.effort.low");
  if (level === "medium") return t("agent.effort.medium");
  if (level === "high") return t("agent.effort.high");
  return t("agent.effort.auto");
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
  const ctxLabel = () =>
    props.model.context_window > 0 ? formatCompactTokens(props.model.context_window) : "";

  return (
    <View
      style={resolveMotionStyle(MOTION.hover)}
      class={`w-full rounded-sm flex-row items-center gap-1 pr-1 ${
        props.selected || props.highlighted
          ? "bg-tint-strong"
          : "bg-transparent hover:bg-tint-field"
      }`}
    >
      <Button
        testID={props.testID}
        selected={props.selected}
        onPress={props.onPress}
        class="flex-1 min-w-0 px-2 py-1.5 rounded-sm flex-row items-center justify-between gap-2"
      >
        <View class="flex-1 min-w-0 gap-0.5 items-start">
          <View class="flex-row items-center gap-1.5 max-w-full">
            <ProviderBrandIcon modelId={props.model.id} preferModel={true} name={props.model.provider_name} kind={props.model.provider_kind} size={15} framed={false} />
            <Text class="text-base font-medium text-foreground truncate">{props.model.display_name || props.model.id}</Text>
            <If when={props.model.is_default}><ToneBadge label={t("agent.model.defaultBadge")} tone="accent" /></If>
          </View>

          <View class="flex-row items-center gap-1 flex-wrap">
            <If when={props.model.capabilities?.thinking}>
              <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
                <Text class="text-xs text-ink-secondary">{t("agent.model.capThinking")}</Text>
              </View>
            </If>
            <If when={props.model.capabilities?.vision}>
              <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
                <Text class="text-xs text-ink-secondary">{t("agent.model.capVision")}</Text>
              </View>
            </If>
            <If when={props.model.capabilities?.tool_use}>
              <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
                <Text class="text-xs text-ink-secondary">{t("agent.model.capTools")}</Text>
              </View>
            </If>
            <If when={Boolean(ctxLabel())}>
              <Text class="text-xs text-ink-tertiary tabular-nums px-0.5">{ctxLabel()}</Text>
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
            ? composerLocaleText("取消收藏模型", "Unpin model")
            : composerLocaleText("收藏模型", "Pin model")
        }
        style={resolveMotionStyle(MOTION.press)}
        onPress={props.onTogglePin}
        class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.94] shrink-0"
      >
        <ToneIcon
          name={props.pinned ? "star-filled" : "star"}
          size={12}
          class={props.pinned ? "tint-attention" : "tint-ink-tertiary"}
        />
      </Button>
    </View>
  );
}

export function ModelSelectorPanel(props: ModelSelectorPopoverProps): JSX.Element {
  // Separate rawQuery (controlled Input display) vs filterQuery (IME-safe debounced filter)
  const rawQuery = signal("");
  const filterQuery = signal("");
  const activeIdx = signal(0);
  const localPinnedIds = signal<string[]>(getCachedPinnedModelIds());
  const localRecentIds = signal<string[]>(getCachedRecentModelIds());
  let searchComposing = false;

  void loadPinnedModelIds().then((ids) => localPinnedIds.set(ids));
  void loadRecentModelIds().then((ids) => localRecentIds.set(ids));

  const prefix = () => props.testIDPrefix ?? "composer";

  const effectivePinnedIds = computed<string[]>(() =>
    props.pinnedModelIds !== undefined ? props.pinnedModelIds : localPinnedIds(),
  );

  const effectiveRecentIds = computed<string[]>(() => {
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const id of [...(props.recentModelIds ?? []), ...localRecentIds()]) {
      if (!seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
    }
    return merged;
  });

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
    groupGatewayModels(props.models, filterQuery(), effectiveRecentIds()),
  );

  const pinnedModels = computed<GatewayModelItem[]>(() => {
    const q = filterQuery().trim();
    if (q) return [];
    const pinnedSet = new Set(effectivePinnedIds());
    if (pinnedSet.size === 0) return [];
    const byId = new Map(props.models.map((m) => [m.id, m]));
    const out: GatewayModelItem[] = [];
    for (const pid of effectivePinnedIds()) {
      const m = byId.get(pid);
      if (m) out.push(m);
    }
    return out;
  });

  const flatItems = computed<FlatSelectableItem[]>(() => {
    const items: FlatSelectableItem[] = [];
    if (showSpaceRow()) items.push({ kind: "space", key: "space:default" });
    for (const agent of filteredHarnesses()) {
      items.push({ kind: "harness", key: `harness:${agent.id}`, agent });
    }
    for (const m of pinnedModels()) {
      items.push({ kind: "model", key: `pin:${m.id}`, model: m });
    }
    for (const m of groupedModels().recent) {
      items.push({ kind: "model", key: `recent:${m.id}`, model: m });
    }
    for (const g of groupedModels().groups) {
      for (const m of g.models) {
        items.push({ kind: "model", key: `opt:${m.id}`, model: m });
      }
    }
    return items;
  });

  const hasAnyResults = computed<boolean>(() => flatItems().length > 0);

  const isLocalHarnessActive = () =>
    Boolean(props.selectedEngineId && props.selectedEngineId.startsWith("harness:"));

  const waitsForNextTurn = () =>
    Boolean(
      props.modeWaits ||
        (props.runningMode && props.targetMode && props.runningMode !== props.targetMode),
    );

  const activeKey = () => {
    const items = flatItems();
    if (items.length === 0) return "";
    const idx = activeIdx() < items.length ? activeIdx() : 0;
    return items[idx]?.key ?? "";
  };

  const handleSelectModel = (model: GatewayModelItem) => {
    void recordRecentModelId(model.id).then((ids) => localRecentIds.set(ids));
    props.onSelectModel(model);
    props.onClose();
  };

  const handleTogglePin = (modelId: string) => {
    if (props.onTogglePinModel) {
      props.onTogglePinModel(modelId);
      return;
    }
    void togglePinnedModelId(modelId).then((ids) => localPinnedIds.set(ids));
  };

  const handleOpenSettings = () => {
    props.onClose();
    if (props.onOpenProviderSettings) {
      props.onOpenProviderSettings();
    } else {
      navigate("settings", { settingsSection: "ai" });
    }
  };

  // Keyboard navigation (`↑`/`↓`/`Enter`) active while panel is mounted/open
  effect(() => {
    const isActive = props.open === undefined ? true : Boolean(props.open);
    if (!isActive) return;

    const safeBind = (combo: string, fn: () => void): (() => void) => {
      try {
        return keymap.bind(combo, fn, { when: "always" });
      } catch {
        return () => {};
      }
    };

    const unbindDown = safeBind("down", () => {
      const len = flatItems().length;
      if (len > 0) activeIdx.update((i) => (i + 1) % len);
    });
    const unbindUp = safeBind("up", () => {
      const len = flatItems().length;
      if (len > 0) activeIdx.update((i) => (i - 1 + len) % len);
    });
    const unbindEnter = safeBind("enter", () => {
      if (searchComposing) return;
      const items = flatItems();
      const idx = activeIdx() < items.length ? activeIdx() : 0;
      const item = items[idx];
      if (!item) return;
      if (item.kind === "space") {
        props.onSelectEngine?.("space:default");
        props.onClose();
      } else if (item.kind === "harness") {
        props.onSelectEngine?.(`harness:${item.agent.id}`);
        props.onClose();
      } else {
        handleSelectModel(item.model);
      }
    });
    return () => {
      unbindDown();
      unbindUp();
      unbindEnter();
    };
  });

  // Strictly only render Reasoning Effort controls when the model genuinely supports effort levels
  const effortLevels = () => props.supportedEffortLevels ?? [];
  const showEffortSlider = computed<boolean>(
    () => effortLevels().length > 0 && Boolean(props.onSelectEffort),
  );
  const currentEffortIndex = computed<number>(() => {
    const levels = effortLevels();
    if (levels.length === 0) return 0;
    const idx = levels.indexOf(props.reasoningEffort ?? levels[0]);
    return idx >= 0 ? idx : 0;
  });

  return (
    <TonePopoverContent
      testID={props.testID ?? `${prefix()}-model-picker`}
      class="w-[336px] gap-1.5"
    >
      {/* Deferred Mode Switch Banner (runningMode vs modeWaits) */}
      <If when={waitsForNextTurn()}>
        <View
          testID={`${prefix()}-mode-waits-banner`}
          style={G2}
          class="px-2.5 py-2 rounded-sm bg-tint-field gap-1.5"
        >
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="clock" size={13} class="tint-foreground shrink-0" />
            <Text class="text-base font-medium text-foreground flex-1 min-w-0 truncate">
              {props.runningMode
                ? `下一轮生效（当前运行：${props.runningMode}）`
                : "下一轮生效"}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <If when={Boolean(props.onStopAndApplyMode)}>
              <Button
                testID={`${prefix()}-mode-stop-apply`}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => {
                  props.onStopAndApplyMode?.();
                  props.onClose();
                }}
                class="px-2.5 py-1.5 rounded-sm bg-tint-strong"
              >
                <Text class="text-base text-foreground">立即停止并应用</Text>
              </Button>
            </If>
            <If when={Boolean(props.onKeepRunningMode)}>
              <Button
                testID={`${prefix()}-mode-keep-running`}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => {
                  props.onKeepRunningMode?.();
                  props.onClose();
                }}
                class="px-2.5 py-1.5 rounded-sm bg-transparent hover:bg-tint-strong"
              >
                <Text class="text-base text-ink-secondary">保持当前模式</Text>
              </Button>
            </If>
          </View>
        </View>
      </If>

      {/* Fill-OR-Border Search Field (zero border on filled surface, IME-safe rawQuery/filterQuery) */}
      <View style={G2} class="min-h-9 px-2.5 py-1 rounded-sm bg-tint-field flex-row items-center gap-1.5">
        <ToneIcon name="search" size={13} class="tint-ink-tertiary shrink-0" />
        <Input
          value={rawQuery()}
          placeholder={t("agent.model.searchPlaceholder")}
          accessibilityLabel={t("agent.model.searchPlaceholder")}
          testID={`${prefix()}-model-search`}
          autoCorrect={false}
          spellCheck={false}
          class="flex-1 text-base text-foreground placeholder:text-ink-tertiary bg-transparent"
          onCompositionChange={({ composing }) => {
            searchComposing = composing;
            if (!composing) {
              filterQuery.set(rawQuery());
              activeIdx.set(0);
            }
          }}
          onChange={({ value }) => {
            rawQuery.set(value);
            if (!searchComposing) {
              filterQuery.set(value);
              activeIdx.set(0);
            }
          }}
        />
        <If when={rawQuery().length > 0}>
          <Button
            testID={`${prefix()}-model-search-clear`}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => {
              rawQuery.set("");
              filterQuery.set("");
              activeIdx.set(0);
            }}
            class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong"
          >
            <ToneIcon name="x" size={10} class="tint-ink-secondary" />
          </Button>
        </If>
      </View>

      {/* Scrollable Provider-Grouped Model & Engine List */}
      <Scroll class="max-h-[268px]" contentClass="gap-2 py-0.5">
        <If
          when={hasAnyResults()}
          else={
            <View class="px-2.5 py-4 items-center gap-2">
              <Text class="text-sm text-ink-tertiary">{t("agent.model.empty")}</Text>
            </View>
          }
        >
          {/* Space Default & Local Harnesses */}
          <If when={showSpaceRow() || filteredHarnesses().length > 0}>
            <View class="gap-0.5">
              <If when={filteredHarnesses().length > 0}>
                <View class="px-2 py-0.5">
                  <Text class="text-sm text-ink-tertiary">
                    {t("agent.model.harnessesGroup")}
                  </Text>
                </View>
              </If>

              <If when={showSpaceRow()}>
                <Button
                  testID="engine-opt-space"
                  style={resolveMotionStyle(MOTION.hover)}
                  onPress={() => {
                    props.onSelectEngine?.("space:default");
                    props.onClose();
                  }}
                  class={`px-2 py-1.5 rounded-sm flex-row items-center justify-between gap-2 ${
                    (props.selectedEngineId === "space:default" && !props.selectedModelId) ||
                    activeKey() === "space:default"
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-row items-center gap-2 flex-1 min-w-0">
                    <EngineIcon engineId="space:default" size={15} />
                    <Text class={`text-base truncate ${props.selectedEngineId === "space:default" && !props.selectedModelId ? "font-medium text-foreground" : "text-foreground"}`}>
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
                      onPress={() => {
                        props.onSelectEngine?.(key());
                        props.onClose();
                      }}
                      class={`px-2 py-1.5 rounded-sm flex-row items-center justify-between gap-2 ${
                        props.selectedEngineId === key() || activeKey() === key()
                          ? "bg-tint-strong"
                          : "bg-transparent hover:bg-tint-field"
                      }`}
                    >
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <EngineIcon engineId={resolveAgentEngineIconId(agent().id)} size={15} />
                        <Text class={`text-base truncate ${props.selectedEngineId === key() ? "font-medium text-foreground" : "text-foreground"}`}>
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

          {/* Pinned Favorites Section */}
          <If when={pinnedModels().length > 0}>
            <View class="gap-0.5">
              <View class="px-2 py-0.5">
                <Text class="text-sm text-ink-tertiary">
                  {composerLocaleText("已收藏", "Pinned")}
                </Text>
              </View>
              <Each of={pinnedModels()} key={(m) => `pin:${m.id}`}>
                {(model) => (
                  <ModelOptionRow
                    model={model()}
                    selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                    highlighted={activeKey() === `pin:${model().id}`}
                    pinned={true}
                    testID={`${prefix()}-model-pin-${model().id}`}
                    pinTestID={`${prefix()}-model-pin-toggle-${model().id}`}
                    onPress={() => handleSelectModel(model())}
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
                <Text class="text-sm text-ink-tertiary">
                  {t("agent.model.recent")}
                </Text>
              </View>
              <Each of={groupedModels().recent} key={(m) => `recent:${m.id}`}>
                {(model) => (
                  <ModelOptionRow
                    model={model()}
                    selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                    highlighted={activeKey() === `recent:${model().id}`}
                    pinned={effectivePinnedIds().includes(model().id)}
                    testID={`${prefix()}-model-recent-${model().id}`}
                    pinTestID={`${prefix()}-model-recent-pin-${model().id}`}
                    onPress={() => handleSelectModel(model())}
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
                  <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                    <ProviderBrandIcon name={group().providerName} modelId={group().models[0]?.id} size={13} framed={false} />
                    <Text class="text-sm text-ink-tertiary truncate">{group().providerName}</Text>
                  </View>
                  <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">{String(group().models.length)}</Text>
                </View>

                <Each of={group().models} key={(m) => m.id}>
                  {(model) => (
                    <ModelOptionRow
                      model={model()}
                      selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                      highlighted={activeKey() === `opt:${model().id}`}
                      pinned={effectivePinnedIds().includes(model().id)}
                      testID={`${prefix()}-model-opt-${model().id}`}
                      pinTestID={`${prefix()}-model-star-${model().id}`}
                      onPress={() => handleSelectModel(model())}
                      onTogglePin={() => handleTogglePin(model().id)}
                    />
                  )}
                </Each>
              </View>
            )}
          </Each>
        </If>
      </Scroll>

      {/* Integrated Reasoning Effort Slider (ONLY shown when model genuinely supports effort) */}
      <If when={showEffortSlider()}>
        <View
          testID={`${prefix()}-model-effort-section`}
          class="border-t border-border pt-2 px-1.5 gap-1.5"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <ToneIcon name="brain" size={13} class="tint-ink-secondary" />
              <Text class="text-base font-medium text-foreground">{t("agent.effort.label")}</Text>
            </View>
            <Text class="text-sm text-ink-secondary tabular-nums">
              {effortLevelLabel(props.reasoningEffort ?? effortLevels()[0] ?? "off")}
            </Text>
          </View>
          <ToneSlider
            testID={`${prefix()}-model-effort-slider`}
            accessibilityLabel={t("agent.effort.label")}
            value={currentEffortIndex()}
            min={0}
            max={Math.max(0, effortLevels().length - 1)}
            step={1}
            onChange={(nextIdx) => {
              const target = effortLevels()[nextIdx];
              if (target) props.onSelectEffort?.(target);
            }}
          />
        </View>
      </If>

      {/* Integrated Approval Mode Strip inside Single Executor Chip (ADR-0008 §5) */}
      <If when={Boolean(props.permissionMode && props.onPermissionModeChange)}>
        <ExecutorModeStrip
          mode={props.permissionMode ?? "guarded"}
          onChange={(nextMode) => props.onPermissionModeChange?.(nextMode)}
          workspaceHint={props.workspaceHint}
          testIDPrefix={prefix()}
        />
      </If>

      {/* Optional usage limit hint */}
      <If when={Boolean(props.usageHint)}>
        <View class="px-2 py-1 rounded-sm bg-tint-field">
          <Text class="text-sm text-ink-secondary">{props.usageHint ?? ""}</Text>
        </View>
      </If>

      {/* Bottom Footer: Direct entry to AI & Model Settings */}
      <View class="border-t border-border pt-1.5">
        <Button
          testID={`${prefix()}-manage-providers-btn`}
          accessibilityLabel={t("settings.ai.manageAction")}
          style={resolveMotionStyle(MOTION.hover)}
          onPress={handleOpenSettings}
          class="w-full px-2 py-2 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center justify-between gap-2"
        >
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="sliders-horizontal" size={13} class="tint-ink-secondary" />
            <Text class="text-base text-foreground">
              {t("settings.ai.manageAction")}
            </Text>
          </View>
          <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary" />
        </Button>
      </View>
    </TonePopoverContent>
  );
}

export interface ModelTriggerButtonProps {
  testID: string;
  labelTestID: string;
  engineId?: string;
  label: string;
  effortLabel?: string;
  modeLabel?: string;
  tight?: boolean;
}

export function ModelTriggerButton(props: ModelTriggerButtonProps): JSX.Element {
  const isHarness = () => Boolean(props.engineId?.startsWith("harness:"));
  const brandKey = () => (!isHarness() ? resolveModelIconKey(props.label) : null);
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={t("agent.selectEngineA11y")}
      style={resolveMotionStyle(MOTION.press)}
      class="min-h-8 px-2.5 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 shrink-0"
    >
      <If when={brandKey() !== null} else={<EngineIcon engineId={resolveAgentEngineIconId(props.engineId)} size={14} />}>
        <ProviderBrandIcon iconKey={brandKey()} size={14} framed={false} />
      </If>
      <Text testID={props.labelTestID} class={`text-base text-foreground truncate ${props.tight ? "max-w-[120px]" : "max-w-[180px]"}`}>
        {props.label}
      </Text>
      <If when={!props.tight && Boolean(props.effortLabel)}>
        <Text class="text-sm text-ink-tertiary shrink-0">{props.effortLabel ?? ""}</Text>
      </If>
      <If when={!props.tight && Boolean(props.modeLabel)}>
        <Text class="text-sm text-ink-tertiary truncate max-w-[84px]">{props.modeLabel ?? ""}</Text>
      </If>
      <ToneIcon name="chevron-down" size={12} class="tint-ink-secondary shrink-0" />
    </Button>
  );
}

export function ModelSelectorPopover(props: ModelSelectorPopoverProps): JSX.Element {
  // When `trigger` is supplied, mount inside direction-aware native `<TonePopover>` (0px shift!)
  if (props.trigger) {
    return (
      <TonePopover
        open={props.open}
        placement="top"
        align="start"
        offset={6}
        accessibilityLabel={t("agent.model.selectModel")}
        onOpenChange={({ open }) => {
          props.onOpenChange?.(open);
          if (!open) props.onClose();
        }}
        trigger={props.trigger}
      >
        <If when={props.open !== false}>
          <ModelSelectorPanel {...props} />
        </If>
      </TonePopover>
    );
  }

  return (
    <View
      style={resolveMotionStyle(MOTION.popover)}
      class="rounded-lg bg-panel border border-outline shadow-tone-m p-1.5 self-start"
    >
      <ModelSelectorPanel {...props} />
    </View>
  );
}
