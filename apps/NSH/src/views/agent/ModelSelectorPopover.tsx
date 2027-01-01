/**
 * ModelSelectorPopover — ZCode-style provider-grouped, searchable model & engine
 * selector popover shared by BOTH `ChatStreamPane` and `BotsStreamPane`.
 * - Conditional mount via `<If when={...}>` (NSH v0.12 invariant).
 * - Independent `signal("")` for search input with Chinese IME guard.
 * - Shows recent models, provider groups, capability badges (Thinking / Vision / Tools),
 *   context window size (`tabular-nums`), and optional local harness engines.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { navigate } from "../../lib/store";
import type { GatewayModelItem, HarnessAgentInfo } from "../../lib/types";
import { EngineIcon, ToneBadge, ToneIcon } from "../../ui";
import { formatHarnessAgentName, resolveAgentEngineIconId } from "./agentState";
import { AGENT_MOTION, G2 } from "./motionPresets";
import { formatCompactTokens, groupGatewayModels } from "./zcodeChatModel";

export interface ModelSelectorPopoverProps {
  models: GatewayModelItem[];
  selectedModelId: string | null;
  recentModelIds?: string[];
  harnesses?: HarnessAgentInfo[];
  selectedEngineId?: string;
  showSpaceDefault?: boolean;
  runningMode?: string | null;
  targetMode?: string | null;
  modeWaits?: boolean;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  onStopAndApplyMode?: () => void;
  onKeepRunningMode?: () => void;
  onClose: () => void;
  testID?: string;
  testIDPrefix?: string;
}

function ModelOptionRow(props: {
  model: GatewayModelItem;
  selected: boolean;
  testID: string;
  onPress: () => void;
}): JSX.Element {
  const ctxLabel = () =>
    props.model.context_window > 0 ? formatCompactTokens(props.model.context_window) : "";

  return (
    <Button
      testID={props.testID}
      selected={props.selected}
      style={AGENT_MOTION.hover}
      onPress={props.onPress}
      class={`w-full px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
        props.selected ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
      }`}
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
              <Text class="text-[11px] text-ink-secondary">{t("agent.model.capThinking")}</Text>
            </View>
          </If>
          <If when={props.model.capabilities?.vision}>
            <View style={G2} class="px-1.5 py-0.5 rounded-[5px] bg-tint-field">
              <Text class="text-[11px] text-ink-secondary">{t("agent.model.capVision")}</Text>
            </View>
          </If>
          <If when={props.model.capabilities?.tool_use}>
            <View style={G2} class="px-1.5 py-0.5 rounded-[5px] bg-tint-field">
              <Text class="text-[11px] text-ink-secondary">{t("agent.model.capTools")}</Text>
            </View>
          </If>
          <If when={Boolean(ctxLabel())}>
            <Text class="text-[11px] text-ink-tertiary tabular-nums px-0.5">
              {ctxLabel()}
            </Text>
          </If>
        </View>
      </View>

      <If when={props.selected}>
        <ToneIcon name="check" size={14} class="tint-foreground shrink-0" />
      </If>
    </Button>
  );
}

export function ModelSelectorPopover(props: ModelSelectorPopoverProps): JSX.Element {
  // Independent per-field signal per NSH v0.12
  const searchQuery = signal("");
  let searchComposing = false;

  const prefix = () => props.testIDPrefix ?? "composer";

  const filteredHarnesses = computed<HarnessAgentInfo[]>(() => {
    const list = props.harnesses ?? [];
    const q = searchQuery().trim().toLowerCase();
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
    const q = searchQuery().trim().toLowerCase();
    if (!q) return true;
    return t("agent.spaceModel").toLowerCase().includes(q) || "default".includes(q);
  });

  const groupedModels = computed(() =>
    groupGatewayModels(props.models, searchQuery(), props.recentModelIds ?? []),
  );

  const hasAnyResults = computed<boolean>(
    () =>
      showSpaceRow() ||
      filteredHarnesses().length > 0 ||
      groupedModels().totalMatches > 0,
  );

  const isLocalHarnessActive = () =>
    Boolean(props.selectedEngineId && props.selectedEngineId.startsWith("harness:"));

  const waitsForNextTurn = () =>
    Boolean(
      props.modeWaits ||
        (props.runningMode && props.targetMode && props.runningMode !== props.targetMode),
    );

  return (
    <View
      testID={props.testID ?? `${prefix()}-model-picker`}
      style={AGENT_MOTION.popover}
      class="w-[320px] self-start rounded-[14px] bg-panel border border-outline shadow-tone-m p-2 gap-1.5"
    >
      {/* Deferred Mode Switch Banner (runningMode vs modeWaits) */}
      <If when={waitsForNextTurn()}>
        <View
          testID={`${prefix()}-mode-waits-banner`}
          style={G2}
          class="px-2.5 py-2 rounded-[10px] bg-tint-field gap-1.5"
        >
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="clock" size={13} class="tint-foreground shrink-0" />
            <Text class="text-xs font-medium text-foreground flex-1 min-w-0 truncate">
              {props.runningMode
                ? `下一轮生效（当前运行：${props.runningMode}）`
                : "下一轮生效"}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 flex-wrap">
            <If when={Boolean(props.onStopAndApplyMode)}>
              <Button
                testID={`${prefix()}-mode-stop-apply`}
                style={AGENT_MOTION.press}
                onPress={() => {
                  props.onStopAndApplyMode?.();
                  props.onClose();
                }}
                class="px-2 py-1 rounded-[7px] bg-tint-strong"
              >
                <Text class="text-xs font-medium text-foreground">立即停止并应用</Text>
              </Button>
            </If>
            <If when={Boolean(props.onKeepRunningMode)}>
              <Button
                testID={`${prefix()}-mode-keep-running`}
                style={AGENT_MOTION.press}
                onPress={() => {
                  props.onKeepRunningMode?.();
                  props.onClose();
                }}
                class="px-2 py-1 rounded-[7px] bg-transparent hover:bg-tint-strong"
              >
                <Text class="text-xs text-ink-secondary">保持当前模式</Text>
              </Button>
            </If>
          </View>
        </View>
      </If>

      {/* Search Bar */}
      <View
        style={G2}
        class="h-8 px-2 rounded-[8px] bg-tint-field border border-border flex-row items-center gap-1.5"
      >
        <ToneIcon name="search" size={13} class="tint-ink-tertiary shrink-0" />
        <Input
          value={searchQuery()}
          placeholder={t("agent.model.searchPlaceholder")}
          accessibilityLabel={t("agent.model.searchPlaceholder")}
          testID={`${prefix()}-model-search`}
          autoCorrect={false}
          spellCheck={false}
          class="flex-1 text-xs text-foreground placeholder:text-ink-tertiary bg-transparent"
          onCompositionChange={({ composing }) => {
            searchComposing = composing;
          }}
          onChange={({ value }) => {
            if (!searchComposing) searchQuery.set(value);
          }}
        />
        <If when={searchQuery().length > 0}>
          <Button
            testID={`${prefix()}-model-search-clear`}
            style={AGENT_MOTION.press}
            onPress={() => searchQuery.set("")}
            class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong"
          >
            <ToneIcon name="x" size={10} class="tint-ink-secondary" />
          </Button>
        </If>
      </View>

      {/* Scrollable Provider-Grouped Model & Engine List */}
      <Scroll class="max-h-[280px]" contentClass="gap-2 py-0.5">
        <If
          when={hasAnyResults()}
          else={
            <View class="px-2.5 py-4 items-center">
              <Text class="text-xs text-ink-tertiary">{t("agent.model.empty")}</Text>
            </View>
          }
        >
          {/* Space Default & Local Harnesses (when provided by ChatStreamPane) */}
          <If when={showSpaceRow() || filteredHarnesses().length > 0}>
            <View class="gap-0.5">
              <If when={filteredHarnesses().length > 0}>
                <View class="px-2 py-0.5">
                  <Text class="text-[11px] font-medium text-ink-tertiary">
                    {t("agent.model.harnessesGroup")}
                  </Text>
                </View>
              </If>

              <If when={showSpaceRow()}>
                <Button
                  testID="engine-opt-space"
                  style={AGENT_MOTION.hover}
                  onPress={() => {
                    props.onSelectEngine?.("space:default");
                    props.onClose();
                  }}
                  class={`px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                    props.selectedEngineId === "space:default" && !props.selectedModelId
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
                      style={AGENT_MOTION.hover}
                      onPress={() => {
                        props.onSelectEngine?.(key());
                        props.onClose();
                      }}
                      class={`px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                        props.selectedEngineId === key()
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

          {/* Recent Models Section */}
          <If when={groupedModels().recent.length > 0}>
            <View class="gap-0.5">
              <View class="px-2 py-0.5">
                <Text class="text-[11px] font-medium text-ink-tertiary">
                  {t("agent.model.recent")}
                </Text>
              </View>
              <Each of={groupedModels().recent} key={(m) => `recent:${m.id}`}>
                {(model) => (
                  <ModelOptionRow
                    model={model()}
                    selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                    testID={`${prefix()}-model-recent-${model().id}`}
                    onPress={() => {
                      props.onSelectModel(model());
                      props.onClose();
                    }}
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
                  <Text class="text-[11px] font-medium text-ink-tertiary truncate">
                    {group().providerName}
                  </Text>
                  <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                    {String(group().models.length)}
                  </Text>
                </View>

                <Each of={group().models} key={(m) => m.id}>
                  {(model) => (
                    <ModelOptionRow
                      model={model()}
                      selected={!isLocalHarnessActive() && props.selectedModelId === model().id}
                      testID={`${prefix()}-model-opt-${model().id}`}
                      onPress={() => {
                        props.onSelectModel(model());
                        props.onClose();
                      }}
                    />
                  )}
                </Each>
              </View>
            )}
          </Each>
        </If>
      </Scroll>

      {/* Footer: Direct entry to AI & Model Settings */}
      <View class="border-t border-border pt-1.5 mt-0.5">
        <Button
          testID={`${prefix()}-manage-ai-btn`}
          accessibilityLabel={t("settings.ai.manageAction")}
          style={AGENT_MOTION.hover}
          onPress={() => {
            props.onClose();
            navigate("settings", { settingsSection: "ai" });
          }}
          class="w-full px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 bg-transparent hover:bg-tint-field"
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="settings" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs font-medium text-ink-secondary truncate">
              {t("settings.ai.manageAction")}
            </Text>
          </View>
          <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
        </Button>
      </View>
    </View>
  );
}
