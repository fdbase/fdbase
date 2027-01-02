/**
 * MemorySidebarRail — 228px left navigation rail for MemoryHub (ADR-0006).
 * Provides scope switching, hot-layer token budget gauge, hierarchical topic tree,
 * category quick filters, and bottom strategy/isolation config entry.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type { MemoryDriverKind, MemoryEntry, MemoryTier } from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  type ToneBadgeTone,
  ToneIcon,
  type ToneIconName,
} from "../../ui";
import {
  type HotBudgetStatus,
  type HotBudgetSummary,
  type TopicTreeGroup,
  type TopicTreeResult,
  UNCATEGORIZED_TOPIC,
} from "./memoryModel";

export interface MemorySidebarRailProps {
  tierFilter: "all" | MemoryTier;
  pinnedOnly: boolean;
  categoryFilter: "all" | MemoryEntry["category"];
  topicFilter: string | null;
  budget: HotBudgetSummary;
  topicTree: TopicTreeResult;
  categoryCounts: Readonly<Record<MemoryEntry["category"], number>>;
  activeDriver: MemoryDriverKind;
  strategySlug: string;
  onSelectScope: (scope: { tier: "all" | MemoryTier; pinnedOnly: boolean }) => void;
  onSelectTopic: (topic: string | null) => void;
  onSelectCategory: (cat: "all" | MemoryEntry["category"]) => void;
  onOpenConfig: () => void;
}

interface ScopeNavItem {
  id: "all" | "hot" | "cold" | "pinned";
  labelKey: MessageKey;
  icon: ToneIconName;
  tier: "all" | MemoryTier;
  pinnedOnly: boolean;
  testID: string;
}

const SCOPE_ITEMS: readonly ScopeNavItem[] = [
  {
    id: "all",
    labelKey: "common.all",
    icon: "blocks",
    tier: "all",
    pinnedOnly: false,
    testID: "memory-rail-scope-all",
  },
  {
    id: "hot",
    labelKey: "memory.tier.hot_index",
    icon: "sparkles",
    tier: "hot_index",
    pinnedOnly: false,
    testID: "memory-rail-scope-hot",
  },
  {
    id: "cold",
    labelKey: "memory.tier.cold_note",
    icon: "file-text",
    tier: "cold_note",
    pinnedOnly: false,
    testID: "memory-rail-scope-cold",
  },
  {
    id: "pinned",
    labelKey: "memory.rail.pinned",
    icon: "star",
    tier: "all",
    pinnedOnly: true,
    testID: "memory-rail-scope-pinned",
  },
];

interface CategoryNavItem {
  category: MemoryEntry["category"];
  labelKey: MessageKey;
}

const CATEGORY_ITEMS: readonly CategoryNavItem[] = [
  { category: "fact", labelKey: "memory.cat.fact" },
  { category: "preference", labelKey: "memory.cat.preference" },
  { category: "decision", labelKey: "memory.cat.decision" },
  { category: "procedure", labelKey: "memory.cat.procedure" },
  { category: "episode", labelKey: "memory.cat.episode" },
];

function budgetBadgeTone(status: HotBudgetStatus): ToneBadgeTone {
  if (status === "healthy") return "neutral";
  if (status === "warning") return "warning";
  return "danger";
}

function budgetBadgeLabel(budget: HotBudgetSummary): string {
  if (budget.status === "healthy") return t("memory.budget.healthy");
  if (budget.status === "warning") return t("memory.budget.warning");
  if (budget.status === "over_soft") return t("memory.budget.overSoft");
  return t("memory.budget.overHard", { hardCap: String(budget.hotHardCap) });
}

function budgetBarColorClass(status: HotBudgetStatus): string {
  if (status === "healthy") return "bg-cobalt";
  if (status === "warning") return "bg-warning";
  return "bg-destructive";
}

function clampBudgetPercent(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0;
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

function hasExpandableChildren(group: TopicTreeGroup): boolean {
  if (group.children.length > 1) return true;
  if (group.children.length === 1 && group.children[0].path !== group.root) return true;
  return false;
}

export function MemorySidebarRail(props: MemorySidebarRailProps): JSX.Element {
  const collapsedGroups = signal<Record<string, boolean>>({});

  const isGroupExpanded = (root: string): boolean => collapsedGroups()[root] !== true;

  const toggleGroupExpanded = (root: string) => {
    const prev = collapsedGroups();
    collapsedGroups.set({
      ...prev,
      [root]: prev[root] !== true,
    });
  };

  const scopeCount = (id: ScopeNavItem["id"]): number => {
    if (id === "all") return props.budget.totalCount;
    if (id === "hot") return props.budget.hotCount;
    if (id === "cold") return props.budget.coldCount;
    return props.budget.pinnedCount;
  };

  const isScopeActive = (item: ScopeNavItem): boolean => {
    if (item.pinnedOnly) return props.pinnedOnly;
    return !props.pinnedOnly && props.tierFilter === item.tier;
  };

  const isOverBudget = () =>
    props.budget.status === "over_soft" || props.budget.status === "over_hard";

  const budgetPercent = () => clampBudgetPercent(props.budget.hotRatio);

  const driverLabel = () => (props.activeDriver === "mcp" ? "MCP" : "builtin.space");

  return (
    <View
      testID="memory-sidebar-rail"
      class="w-[244px] shrink-0 border-r border-border bg-surface flex-col justify-between select-none"
    >
      <Scroll class="flex-1 min-h-0" contentClass="px-2.5 py-3 gap-4">
        {/* 1. Scope & Tier Navigation */}
        <View class="gap-1">
          <Text class="px-2 pb-0.5 text-sm font-medium text-ink-tertiary">
            {t("memory.rail.scope")}
          </Text>
          <Each of={SCOPE_ITEMS} key={(item) => item.id}>
            {(item) => {
              const active = () => isScopeActive(item());
              const isHotAccent = () => item().id === "hot" && active();
              return (
                <Button
                  selected={active()}
                  testID={item().testID}
                  accessibilityLabel={t(item().labelKey)}
                  style={MOTION.press}
                  onPress={() =>
                    props.onSelectScope({
                      tier: item().tier,
                      pinnedOnly: item().pinnedOnly,
                    })
                  }
                  class={`w-full min-h-8 py-1 px-2 flex-row items-center justify-between gap-2 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                    isHotAccent()
                      ? "bg-cobalt/12"
                      : active()
                        ? "bg-tint-strong"
                        : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <ToneIcon
                      name={item().icon}
                      size={14}
                      class={
                        isHotAccent()
                          ? "tint-cobalt"
                          : active()
                            ? "tint-foreground"
                            : "tint-ink-secondary"
                      }
                    />
                    <Text
                      class={`text-base truncate ${
                        isHotAccent()
                          ? "font-medium text-cobalt"
                          : active()
                            ? "font-medium text-foreground"
                            : "text-ink-secondary"
                      }`}
                    >
                      {t(item().labelKey)}
                    </Text>
                  </View>
                  <Text
                    class={`text-xs tabular-nums shrink-0 ${
                      isHotAccent()
                        ? "font-medium text-cobalt"
                        : active()
                          ? "font-medium text-foreground"
                          : "text-ink-tertiary"
                    }`}
                  >
                    {String(scopeCount(item().id))}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        {/* 2. Hot-Layer Token Budget Micro-Dashboard */}
        <View
          testID="memory-rail-budget"
          style={G2}
          class="rounded-[12px] border border-border bg-tint-field/50 px-2.5 py-2.5 gap-2"
        >
          <View class="flex-row items-center justify-between gap-1.5">
            <Text class="text-sm font-medium text-foreground truncate">
              {t("memory.budget.title")}
            </Text>
            <ToneBadge
              label={budgetBadgeLabel(props.budget)}
              tone={budgetBadgeTone(props.budget.status)}
            />
          </View>

          <View class="h-1.5 w-full rounded-full bg-tint-strong overflow-hidden">
            <View
              style={{ width: `${budgetPercent()}%` }}
              class={`h-full rounded-full ${budgetBarColorClass(props.budget.status)}`}
            />
          </View>

          <View class="gap-1">
            <Text class="text-xs tabular-nums text-ink-secondary">
              {`${props.budget.hotUsed}/${props.budget.hotCap} tok`}
            </Text>
            <If when={isOverBudget()}>
              <Text class="text-sm leading-snug text-destructive tabular-nums">
                {t("memory.budget.hardCapHint", {
                  hardCap: String(props.budget.hotHardCap),
                })}
              </Text>
            </If>
          </View>
        </View>

        {/* 3. Hierarchical Topic Directory Tree */}
        <View class="gap-1">
          <Text class="px-2 pb-0.5 text-sm font-medium text-ink-tertiary">
            {t("memory.rail.topics")}
          </Text>

          <Button
            selected={props.topicFilter === null}
            testID="memory-topic-all"
            accessibilityLabel={t("memory.rail.allTopics")}
            style={MOTION.press}
            onPress={() => props.onSelectTopic(null)}
            class={`w-full min-h-8 py-1 px-2 flex-row items-center justify-between gap-2 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
              props.topicFilter === null
                ? "bg-tint-strong"
                : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon
                name="folder"
                size={14}
                class={props.topicFilter === null ? "tint-foreground" : "tint-ink-secondary"}
              />
              <Text
                class={`text-base truncate ${
                  props.topicFilter === null
                    ? "font-medium text-foreground"
                    : "text-ink-secondary"
                }`}
              >
                {t("memory.rail.allTopics")}
              </Text>
            </View>
            <Text
              class={`text-xs tabular-nums shrink-0 ${
                props.topicFilter === null
                  ? "font-medium text-foreground"
                  : "text-ink-tertiary"
              }`}
            >
              {String(props.budget.totalCount)}
            </Text>
          </Button>

          <Each of={props.topicTree.groups} key={(group) => group.root}>
            {(group) => {
              const expandable = () => hasExpandableChildren(group());
              const expanded = () => isGroupExpanded(group().root);
              const groupSelected = () => props.topicFilter === group().root;

              return (
                <View class="gap-0.5">
                  <View class="flex-row items-center gap-0.5">
                    <If
                      when={expandable()}
                      else={<View class="w-5 h-7 shrink-0" />}
                    >
                      <Button
                        testID={`memory-topic-toggle-${group().root}`}
                        accessibilityLabel={group().label}
                        style={MOTION.press}
                        onPress={() => toggleGroupExpanded(group().root)}
                        class="w-5 h-7 items-center justify-center rounded-[6px] hover:bg-tint-field active:scale-[0.94] shrink-0"
                      >
                        <ToneIcon
                          name={expanded() ? "chevron-down" : "chevron-right"}
                          size={12}
                          class="tint-ink-secondary"
                        />
                      </Button>
                    </If>

                    <Button
                      selected={groupSelected()}
                      testID={`memory-topic-node-${group().root}`}
                      accessibilityLabel={group().label}
                      style={MOTION.press}
                      onPress={() => props.onSelectTopic(group().root)}
                      class={`flex-1 min-w-0 min-h-8 py-1 px-1.5 flex-row items-center justify-between gap-1.5 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                        groupSelected()
                          ? "bg-tint-strong"
                          : "bg-transparent hover:bg-tint-field"
                      }`}
                    >
                      <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                        <ToneIcon
                          name="folder"
                          size={13}
                          class={groupSelected() ? "tint-foreground" : "tint-ink-secondary"}
                        />
                        <Text
                          class={`text-base truncate ${
                            groupSelected()
                              ? "font-medium text-foreground"
                              : "text-ink-secondary"
                          }`}
                        >
                          {group().label}
                        </Text>
                      </View>
                      <Text
                        class={`text-xs tabular-nums shrink-0 ${
                          groupSelected()
                            ? "font-medium text-foreground"
                            : "text-ink-tertiary"
                        }`}
                      >
                        {String(group().total)}
                      </Text>
                    </Button>
                  </View>

                  <If when={expandable() && expanded()}>
                    <View class="pl-5 gap-0.5">
                      <Each of={group().children} key={(child) => child.path}>
                        {(child) => {
                          const childSelected = () => props.topicFilter === child().path;
                          return (
                            <Button
                              selected={childSelected()}
                              testID={`memory-topic-node-${child().path}`}
                              accessibilityLabel={child().path}
                              style={MOTION.press}
                              onPress={() => props.onSelectTopic(child().path)}
                              class={`w-full min-h-8 py-1 px-2 flex-row items-center justify-between gap-1.5 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                                childSelected()
                                  ? "bg-tint-strong"
                                  : "bg-transparent hover:bg-tint-field"
                              }`}
                            >
                              <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                                <ToneIcon
                                  name="file-text"
                                  size={12}
                                  class={
                                    childSelected() ? "tint-foreground" : "tint-ink-secondary"
                                  }
                                />
                                <Text
                                  class={`text-base truncate ${
                                    childSelected()
                                      ? "font-medium text-foreground"
                                      : "text-ink-secondary"
                                  }`}
                                >
                                  {child().label}
                                </Text>
                              </View>
                              <Text
                                class={`text-xs tabular-nums shrink-0 ${
                                  childSelected()
                                    ? "font-medium text-foreground"
                                    : "text-ink-tertiary"
                                }`}
                              >
                                {String(child().total)}
                              </Text>
                            </Button>
                          );
                        }}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>

          <If when={props.topicTree.uncategorizedCount > 0}>
            <Button
              selected={props.topicFilter === UNCATEGORIZED_TOPIC}
              testID="memory-topic-uncategorized"
              accessibilityLabel={t("memory.rail.uncategorized")}
              style={MOTION.press}
              onPress={() => props.onSelectTopic(UNCATEGORIZED_TOPIC)}
              class={`w-full min-h-8 py-1 px-2 flex-row items-center justify-between gap-2 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                props.topicFilter === UNCATEGORIZED_TOPIC
                  ? "bg-tint-strong"
                  : "bg-transparent hover:bg-tint-field"
              }`}
            >
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <ToneIcon
                  name="file-text"
                  size={13}
                  class={
                    props.topicFilter === UNCATEGORIZED_TOPIC
                      ? "tint-foreground"
                      : "tint-ink-secondary"
                  }
                />
                <Text
                  class={`text-base truncate ${
                    props.topicFilter === UNCATEGORIZED_TOPIC
                      ? "font-medium text-foreground"
                      : "text-ink-secondary"
                  }`}
                >
                  {t("memory.rail.uncategorized")}
                </Text>
              </View>
              <Text
                class={`text-xs tabular-nums shrink-0 ${
                  props.topicFilter === UNCATEGORIZED_TOPIC
                    ? "font-medium text-foreground"
                    : "text-ink-tertiary"
                }`}
              >
                {String(props.topicTree.uncategorizedCount)}
              </Text>
            </Button>
          </If>
        </View>

        {/* 4. Memory Category Quick Filter */}
        <View class="gap-1">
          <Text class="px-2 pb-0.5 text-sm font-medium text-ink-tertiary">
            {t("memory.rail.categories")}
          </Text>
          <Each of={CATEGORY_ITEMS} key={(item) => item.category}>
            {(item) => {
              const active = () => props.categoryFilter === item().category;
              const count = () => props.categoryCounts[item().category] ?? 0;
              return (
                <Button
                  selected={active()}
                  testID={`memory-rail-cat-${item().category}`}
                  accessibilityLabel={t(item().labelKey)}
                  style={MOTION.press}
                  onPress={() =>
                    props.onSelectCategory(active() ? "all" : item().category)
                  }
                  class={`w-full min-h-8 py-1 px-2 flex-row items-center justify-between gap-2 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                    active()
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <ToneIcon
                      name={active() ? "check" : "brain"}
                      size={13}
                      class={active() ? "tint-foreground" : "tint-ink-secondary"}
                    />
                    <Text
                      class={`text-base truncate ${
                        active()
                          ? "font-medium text-foreground"
                          : "text-ink-secondary"
                      }`}
                    >
                      {t(item().labelKey)}
                    </Text>
                  </View>
                  <Text
                    class={`text-xs tabular-nums shrink-0 ${
                      active()
                        ? "font-medium text-foreground"
                        : "text-ink-tertiary"
                    }`}
                  >
                    {String(count())}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </Scroll>

      {/* 5. Bottom Strategy & Isolation Entry */}
      <View class="border-t border-border p-2.5">
        <Button
          testID="memory-rail-config-btn"
          accessibilityLabel={t("memory.config.open")}
          style={MOTION.press}
          onPress={props.onOpenConfig}
          class="w-full px-2.5 py-2 flex-col gap-1 rounded-[10px] border border-border bg-tint-field/50 hover:bg-tint-field active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
        >
          <View class="w-full flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
              <ToneIcon name="lock" size={13} class="tint-ink-secondary shrink-0" />
              <Text class="text-base font-medium text-foreground truncate">
                {driverLabel()}
              </Text>
            </View>
            <ToneIcon name="settings" size={13} class="tint-ink-secondary shrink-0" />
          </View>
          <Text class="w-full text-xs font-mono text-ink-tertiary leading-tight">
            {props.strategySlug}
          </Text>
        </Button>
      </View>
    </View>
  );
}
