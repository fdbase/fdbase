/**
 * BotsRosterSidebar — Tone UI left roster for AI Colleagues & Collaborative Rooms (`core.bots`).
 * - Strictly separates multi-bot Collaborative Rooms (`participant_bot_ids.length !== 1`) from
 *   1:1 AI Colleagues direct chats, eliminating duplicate thread rows.
 * - Enforces Three Dots discipline ("无事无点"): failed > pending_approval > running > unread > none.
 * - Zero-colleague first-run onboarding card with 3 one-click role presets.
 * - Strictly adheres to NSH v0.12 rules: no props destructuring, independent `signal("")` with
 *   CJK IME guard via `ToneInput`, and `<If when={...}>` conditional mounting.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  BotAttentionDot,
  BotSummary,
  BotThreadSummary,
  BotTriggerDto,
} from "../../lib/types";
import { MOTION, ToneBadge, ToneButton, ToneIcon, ToneInput } from "../../ui";
import {
  BOT_ROLE_PRESETS,
  type BotHarnessStatus,
  type BotRolePreset,
  type BotStreamingReply,
  type BotSummaryWithHarness,
  findDirectThreadForBot,
  formatLocalHarnessBadge,
  formatShortTime,
  hasActiveDutyTrigger,
  normalizeHarnessEngine,
  resolveBotAvatarIcon,
} from "./botsData";
import { bt } from "./botsI18n";

export type BotsRosterFilter = "all" | "pending_approval" | "duty";

export interface BotsRosterSidebarProps {
  bots: BotSummaryWithHarness[];
  harnessStatusByBotId?: Record<string, BotHarnessStatus>;
  threads: BotThreadSummary[];
  triggers: BotTriggerDto[];
  activeThreadId: string | null;
  selectedBotId: string | null;
  threadPreviews: Record<string, string>;
  attentionDots: Record<string, BotAttentionDot>;
  streamingByKey?: Record<string, BotStreamingReply>;
  filter?: BotsRosterFilter;
  onChangeFilter?: (next: BotsRosterFilter) => void;
  searchQuery?: string;
  onChangeSearch?: (next: string) => void;
  onSelectThread: (threadId: string) => void;
  onSelectBot: (bot: BotSummary) => void;
  onOpenCreateBot: (presetId?: BotRolePreset["id"]) => void;
  onOpenCreateRoom: () => void;
  onRequestDeleteThread?: (thread: BotThreadSummary) => void;
}

type RosterIndicatorState = "failed" | "pending_approval" | "running" | "unread" | "none";

const INDICATOR_RANK: Record<RosterIndicatorState, number> = {
  none: 0,
  unread: 1,
  running: 2,
  pending_approval: 3,
  failed: 4,
};

function mergeIndicator(
  a: RosterIndicatorState,
  b: RosterIndicatorState,
): RosterIndicatorState {
  return INDICATOR_RANK[b] > INDICATOR_RANK[a] ? b : a;
}

function dotToIndicator(dot: BotAttentionDot | undefined): RosterIndicatorState {
  if (dot === "failed") return "failed";
  if (dot === "pending_approval") return "pending_approval";
  if (dot === "unread") return "unread";
  return "none";
}

function indicatorDotClass(state: RosterIndicatorState): string {
  if (state === "failed") return "bg-destructive";
  if (state === "pending_approval") return "bg-warning";
  if (state === "running") return "bg-primary";
  if (state === "unread") return "bg-foreground";
  return "";
}

function formatThreadPreviewText(raw: string): string {
  const cleaned = raw
    .replace(/```tool_trace[\s\S]*?```/g, "")
    .replace(/```[a-zA-Z0-9_+-]*\n?/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || raw.trim();
}

function formatCompactEngineBadge(raw?: string | null): string {
  const norm = normalizeHarnessEngine(raw);
  switch (norm) {
    case "zeroclaw":
      return "ZeroClaw";
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
    case "react":
      return "ReAct";
    case "acp":
      return "ACP";
    case "pty":
      return "PTY";
    default:
      return norm;
  }
}

function botInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : "?";
}

export function BotsRosterSidebar(props: BotsRosterSidebarProps): JSX.Element {
  // Independent per-field search signals (NSH v0.12 invariant + CJK IME guard)
  const searchInput = signal(props.searchQuery ?? "");
  const committedSearch = signal(props.searchQuery ?? "");
  const internalFilter = signal<BotsRosterFilter>("all");

  const activeFilter = computed<BotsRosterFilter>(() => props.filter ?? internalFilter());
  const activeQuery = computed<string>(() =>
    (props.searchQuery !== undefined ? props.searchQuery : committedSearch())
      .trim()
      .toLowerCase(),
  );

  const setFilter = (next: BotsRosterFilter) => {
    internalFilter.set(next);
    props.onChangeFilter?.(next);
  };

  const handleClearSearch = () => {
    searchInput.set("");
    committedSearch.set("");
    props.onChangeSearch?.("");
  };

  const botsById = computed<Map<string, BotSummary>>(() => {
    const map = new Map<string, BotSummary>();
    for (const b of props.bots) {
      map.set(b.id, b);
    }
    return map;
  });

  const runningThreadIds = computed<Set<string>>(() => {
    const set = new Set<string>();
    const map = props.streamingByKey;
    if (!map) return set;
    for (const item of Object.values(map)) {
      if (!item.done && item.thread_id) {
        set.add(item.thread_id);
      }
    }
    return set;
  });

  const runningBotIds = computed<Set<string>>(() => {
    const set = new Set<string>();
    const map = props.streamingByKey;
    if (!map) return set;
    for (const item of Object.values(map)) {
      if (!item.done && item.bot_id) {
        set.add(item.bot_id);
      }
    }
    return set;
  });

  const resolveThreadIndicator = (th: BotThreadSummary): RosterIndicatorState => {
    let state = dotToIndicator(props.attentionDots[th.id]);
    if (runningThreadIds().has(th.id)) {
      state = mergeIndicator(state, "running");
    }
    return state;
  };

  const resolveBotIndicator = (bot: BotSummary): RosterIndicatorState => {
    let state = dotToIndicator(props.attentionDots[bot.id]);
    const directThread = findDirectThreadForBot(props.threads, bot.id);
    if (directThread) {
      state = mergeIndicator(state, dotToIndicator(props.attentionDots[directThread.id]));
      if (runningThreadIds().has(directThread.id)) {
        state = mergeIndicator(state, "running");
      }
    }
    if (runningBotIds().has(bot.id)) {
      state = mergeIndicator(state, "running");
    }
    return state;
  };

  // Strictly separate collaborative group rooms (`participant_bot_ids.length !== 1`)
  const groupThreads = computed<BotThreadSummary[]>(() =>
    props.threads.filter((th) => th.participant_bot_ids.length !== 1),
  );

  const pendingApprovalCount = computed<number>(() => {
    const flagged = new Set<string>();
    for (const th of groupThreads()) {
      if (props.attentionDots[th.id] === "pending_approval") {
        flagged.add(`th:${th.id}`);
      }
    }
    for (const bot of props.bots) {
      if (resolveBotIndicator(bot) === "pending_approval") {
        flagged.add(`bot:${bot.id}`);
      }
    }
    return flagged.size;
  });

  const dutyBotCount = computed<number>(() => {
    let count = 0;
    for (const bot of props.bots) {
      if (hasActiveDutyTrigger(props.triggers, bot.id)) {
        count += 1;
      }
    }
    return count;
  });

  const filteredRooms = computed<BotThreadSummary[]>(() => {
    const q = activeQuery();
    const filter = activeFilter();
    const map = botsById();
    return groupThreads().filter((th) => {
      if (q) {
        const titleMatch = th.title.toLowerCase().includes(q);
        const memberMatch = th.participant_bot_ids.some((id) => {
          const b = map.get(id);
          return b ? b.name.toLowerCase().includes(q) || b.slug.toLowerCase().includes(q) : false;
        });
        if (!titleMatch && !memberMatch) return false;
      }
      if (filter === "pending_approval") {
        if (props.attentionDots[th.id] === "pending_approval") return true;
        return th.participant_bot_ids.some(
          (id) => props.attentionDots[id] === "pending_approval",
        );
      }
      if (filter === "duty") {
        return th.participant_bot_ids.some((id) => hasActiveDutyTrigger(props.triggers, id));
      }
      return true;
    });
  });

  const filteredBots = computed<BotSummaryWithHarness[]>(() => {
    const q = activeQuery();
    const filter = activeFilter();
    return props.bots.filter((b) => {
      if (q) {
        const hit =
          b.name.toLowerCase().includes(q) ||
          b.slug.toLowerCase().includes(q) ||
          b.description.toLowerCase().includes(q);
        if (!hit) return false;
      }
      if (filter === "pending_approval") {
        return resolveBotIndicator(b) === "pending_approval";
      }
      if (filter === "duty") {
        return hasActiveDutyTrigger(props.triggers, b.id);
      }
      return true;
    });
  });

  const filterPillClass = (key: BotsRosterFilter, emphasized: boolean): string => {
    if (activeFilter() === key) {
      return "bg-tint-strong border-outline";
    }
    if (emphasized) {
      return "bg-tint-field border-border hover:bg-tint-strong";
    }
    return "bg-transparent border-transparent hover:bg-tint-field";
  };

  return (
    <View
      testID="bots-roster-pane"
      class="flex-1 w-full min-h-0 border-r border-border bg-surface flex-col"
    >
      {/* Top Search + Single-Primary CTA Actions + Quick Filter Capsules */}
      <View class="p-3 gap-2 border-b border-border">
        <ToneInput
          value={props.searchQuery !== undefined ? props.searchQuery : searchInput()}
          placeholder={bt("roster.searchPlaceholder")}
          testID="bots-roster-search"
          prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
          suffix={
            <If
              when={
                (props.searchQuery !== undefined ? props.searchQuery : searchInput()).length > 0
              }
            >
              <Button
                testID="bots-roster-search-clear"
                accessibilityLabel="清空搜索"
                style={MOTION.press}
                onPress={handleClearSearch}
                class="h-5 w-5 rounded-full items-center justify-center hover:bg-tint-strong"
              >
                <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
              </Button>
            </If>
          }
          onChange={(v) => {
            searchInput.set(v);
            if (v === "") {
              committedSearch.set("");
              props.onChangeSearch?.("");
            }
          }}
          onCommittedChange={(v) => {
            committedSearch.set(v);
            props.onChangeSearch?.(v);
          }}
        />

        <View class="flex-row items-center gap-1.5">
          <ToneButton
            variant="primary"
            size="sm"
            label="+ 同事"
            testID="bots-new-bot-btn"
            class="flex-1"
            onPress={() => props.onOpenCreateBot()}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            label="+ 群聊"
            testID="bots-new-room-btn"
            class="flex-1"
            onPress={props.onOpenCreateRoom}
          />
        </View>

        {/* Quick Filter Capsules */}
        <View testID="bots-roster-filters" class="flex-row items-center gap-1">
          <Button
            selected={activeFilter() === "all"}
            testID="bots-filter-all"
            style={MOTION.press}
            onPress={() => setFilter("all")}
            class={`rounded-full border px-2 py-0.5 flex-row items-center gap-1 ${filterPillClass("all", false)}`}
          >
            <Text
              class={`text-[11px] ${
                activeFilter() === "all"
                  ? "font-medium text-foreground"
                  : "text-ink-secondary"
              }`}
            >
              {bt("roster.filter.all")}
            </Text>
          </Button>

          <Button
            selected={activeFilter() === "pending_approval"}
            testID="bots-filter-pending_approval"
            style={MOTION.press}
            onPress={() => setFilter("pending_approval")}
            class={`rounded-full border px-2 py-0.5 flex-row items-center gap-1 ${filterPillClass(
              "pending_approval",
              pendingApprovalCount() > 0,
            )}`}
          >
            <If when={pendingApprovalCount() > 0}>
              <View class="h-1.5 w-1.5 rounded-full bg-warning shrink-0" />
            </If>
            <Text
              class={`text-[11px] tabular-nums ${
                activeFilter() === "pending_approval" || pendingApprovalCount() > 0
                  ? "font-medium text-foreground"
                  : "text-ink-tertiary"
              }`}
            >
              {pendingApprovalCount() > 0
                ? `${bt("roster.filter.pendingApproval")}(${pendingApprovalCount()})`
                : bt("roster.filter.pendingApproval")}
            </Text>
          </Button>

          <Button
            selected={activeFilter() === "duty"}
            testID="bots-filter-duty"
            style={MOTION.press}
            onPress={() => setFilter("duty")}
            class={`rounded-full border px-2 py-0.5 flex-row items-center gap-1 ${filterPillClass("duty", false)}`}
          >
            <Text
              class={`text-[11px] tabular-nums ${
                activeFilter() === "duty"
                  ? "font-medium text-foreground"
                  : "text-ink-secondary"
              }`}
            >
              {dutyBotCount() > 0
                ? `${bt("roster.filter.onDuty")}(${dutyBotCount()})`
                : bt("roster.filter.onDuty")}
            </Text>
          </Button>
        </View>
      </View>

      <Scroll class="flex-1" contentClass="p-2.5 gap-4">
        {/* Zero-Bot First-Run Onboarding Card */}
        <If
          when={props.bots.length === 0}
          else={
            <>
              {/* Upper Section: Collaborative Group Rooms (`participant_bot_ids.length !== 1`) */}
              <View class="gap-1">
                <View class="flex-row items-center justify-between px-1.5 py-0.5">
                  <Text class="text-xs font-medium text-ink-tertiary">
                    {bt("roster.group.rooms")}
                  </Text>
                  <Text class="text-[11px] text-ink-tertiary tabular-nums">
                    {String(filteredRooms().length)}
                  </Text>
                </View>

                <If
                  when={filteredRooms().length > 0}
                  else={
                    <View class="px-2 py-2">
                      <Text class="text-xs text-ink-tertiary">
                        {activeQuery() || activeFilter() !== "all"
                          ? bt("roster.empty")
                          : "暂无协作群聊"}
                      </Text>
                    </View>
                  }
                >
                  <View class="gap-1">
                    <Each of={filteredRooms()} key={(th) => th.id}>
                      {(th) => {
                        const isSelected = () => props.activeThreadId === th().id;
                        const indicator = () => resolveThreadIndicator(th());
                        const preview = () => {
                          const raw = props.threadPreviews[th().id];
                          if (raw) return formatThreadPreviewText(raw);
                          return bt("roster.memberCount", {
                            count: th().participant_bot_ids.length,
                          });
                        };
                        const memberAvatars = () => {
                          const map = botsById();
                          return th()
                            .participant_bot_ids.slice(0, 3)
                            .map((id) => {
                              const b = map.get(id);
                              return {
                                id,
                                icon: resolveBotAvatarIcon(b?.avatar_emoji),
                                initial: botInitial(b?.name ?? "?"),
                              };
                            });
                        };

                        return (
                          <View
                            class={`w-full flex-row items-start rounded-[10px] ${
                              isSelected()
                                ? "bg-tint-strong"
                                : "bg-transparent hover:bg-tint-field"
                            }`}
                          >
                            <Button
                              selected={isSelected()}
                              testID={`bots-thread-${th().id}`}
                              style={MOTION.press}
                              onPress={() => props.onSelectThread(th().id)}
                              class="flex-1 min-w-0 px-2.5 py-2 gap-1 items-start bg-transparent"
                            >
                              <View class="w-full flex-row items-center justify-between gap-1.5">
                                <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                                  <If when={indicator() !== "none"}>
                                    <View
                                      testID={`bots-thread-dot-${th().id}`}
                                      class={`h-2 w-2 rounded-full shrink-0 ${indicatorDotClass(indicator())}`}
                                    />
                                  </If>
                                  <Text
                                    class={`text-sm truncate flex-1 ${
                                      isSelected()
                                        ? "font-medium text-foreground"
                                        : "text-foreground"
                                    }`}
                                  >
                                    {th().title}
                                  </Text>
                                </View>
                                <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                                  {formatShortTime(th().updated_at)}
                                </Text>
                              </View>

                              <View class="w-full flex-row items-center gap-1.5">
                                <If when={memberAvatars().length > 0}>
                                  <View class="flex-row items-center shrink-0">
                                    <Each of={memberAvatars()} key={(m) => m.id}>
                                      {(m) => (
                                        <View class="h-4 w-4 rounded-full bg-tint-group border border-surface items-center justify-center -ml-1 first:ml-0">
                                          <If
                                            when={Boolean(m().icon)}
                                            else={
                                              <Text class="text-xs text-ink-secondary">
                                                {m().initial}
                                              </Text>
                                            }
                                          >
                                            <ToneIcon
                                              name={m().icon!}
                                              size={10}
                                              class="tint-ink-secondary"
                                            />
                                          </If>
                                        </View>
                                      )}
                                    </Each>
                                  </View>
                                </If>
                                <Text class="text-[11px] text-ink-tertiary shrink-0 tabular-nums">
                                  {bt("roster.memberCount", {
                                    count: th().participant_bot_ids.length,
                                  })}
                                </Text>
                                <Text class="text-xs text-ink-secondary truncate flex-1">
                                  {preview()}
                                </Text>
                              </View>
                            </Button>

                            <If when={Boolean(props.onRequestDeleteThread)}>
                              <Button
                                testID={`bots-thread-delete-${th().id}`}
                                accessibilityLabel={`删除群聊 ${th().title}`}
                                style={MOTION.press}
                                onPress={() => props.onRequestDeleteThread?.(th())}
                                class="mt-1.5 mr-1.5 h-6 w-6 rounded-[6px] items-center justify-center opacity-50 hover:opacity-100 hover:bg-tint-strong shrink-0"
                              >
                                <ToneIcon name="trash-2" size={12} class="tint-ink-tertiary" />
                              </Button>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>

              {/* Lower Section: AI Colleagues (1:1 Direct Chat) */}
              <View class="gap-1">
                <View class="flex-row items-center justify-between px-1.5 py-0.5">
                  <Text class="text-xs font-medium text-ink-tertiary">
                    {bt("roster.group.bots")}
                  </Text>
                  <Text class="text-[11px] text-ink-tertiary tabular-nums">
                    {String(filteredBots().length)}
                  </Text>
                </View>

                <If
                  when={filteredBots().length > 0}
                  else={
                    <View class="px-2 py-2">
                      <Text class="text-xs text-ink-tertiary">{bt("roster.empty")}</Text>
                    </View>
                  }
                >
                  <View class="gap-1">
                    <Each of={filteredBots()} key={(b) => b.id}>
                      {(bot) => {
                        const isFocused = () => props.selectedBotId === bot().id;
                        const isOnDuty = () => hasActiveDutyTrigger(props.triggers, bot().id);
                        const indicator = () => resolveBotIndicator(bot());
                        const avatarIcon = () => resolveBotAvatarIcon(bot().avatar_emoji);
                        const avatarInitial = () => botInitial(bot().name);
                        const localBadge = () =>
                          formatLocalHarnessBadge(
                            bot().local_harness_binding,
                            props.harnessStatusByBotId?.[bot().id],
                          );

                        return (
                          <Button
                            selected={isFocused()}
                            testID={`bots-bot-${bot().id}`}
                            style={MOTION.press}
                            onPress={() => props.onSelectBot(bot())}
                            class={`w-full rounded-[10px] px-2.5 py-2 flex-row items-center gap-2 ${
                              isFocused()
                                ? "bg-tint-group"
                                : "bg-transparent hover:bg-tint-field"
                            } ${bot().enabled ? "" : "opacity-60"}`}
                          >
                            {/* Avatar: Monochrome Icon or Initial Circle */}
                            <View class="h-7 w-7 rounded-full bg-tint-strong items-center justify-center shrink-0">
                              <If
                                when={Boolean(avatarIcon())}
                                else={
                                  <Text class="text-xs font-medium text-foreground">
                                    {avatarInitial()}
                                  </Text>
                                }
                              >
                                <ToneIcon
                                  name={avatarIcon()!}
                                  size={14}
                                  class="tint-foreground"
                                />
                              </If>
                            </View>

                            {/* Name + @slug + Engine / Local Harness + Duty / Three Dots */}
                            <View class="flex-1 min-w-0 gap-0.5">
                              <View class="w-full flex-row items-center justify-between gap-1.5">
                                <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                                  <If when={indicator() !== "none"}>
                                    <View
                                      testID={`bots-dot-${bot().id}`}
                                      class={`h-2 w-2 rounded-full shrink-0 ${indicatorDotClass(indicator())}`}
                                    />
                                  </If>
                                  <Text class="text-sm font-medium text-foreground truncate">
                                    {bot().name}
                                  </Text>
                                </View>
                                <If
                                  when={Boolean(localBadge())}
                                  else={
                                    <ToneBadge
                                      label={formatCompactEngineBadge(bot().harness_engine)}
                                      tone="neutral"
                                    />
                                  }
                                >
                                  <View testID={`bots-roster-harness-${bot().id}`}>
                                    <ToneBadge
                                      label={localBadge()!.shortLabel}
                                      tone={localBadge()!.tone}
                                    />
                                  </View>
                                </If>
                              </View>

                              <View class="w-full flex-row items-center justify-between gap-1.5">
                                <Text class="text-xs text-ink-tertiary truncate flex-1">
                                  {`@${bot().slug}`}
                                </Text>
                                <View class="flex-row items-center gap-1.5 shrink-0">
                                  <If when={indicator() === "running"}>
                                    <Text class="text-[11px] font-medium text-primary">
                                      {bt("msg.streaming")}
                                    </Text>
                                  </If>
                                  <If when={!bot().enabled}>
                                    <Text class="text-[11px] text-ink-tertiary">
                                      {bt("roster.disabledBadge")}
                                    </Text>
                                  </If>
                                  <If when={bot().enabled && isOnDuty()}>
                                    <Text
                                      testID={`bots-duty-${bot().id}`}
                                      class="text-[11px] font-medium text-ink-secondary"
                                    >
                                      {bt("roster.onDutyBadge")}
                                    </Text>
                                  </If>
                                </View>
                              </View>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>
            </>
          }
        >
          {/* Tone UI Minimal First-Run Onboarding Card (0 Bots) */}
          <View
            testID="bots-roster-empty-onboarding"
            class="rounded-[12px] border border-border bg-tint-group p-3 gap-2.5"
          >
            <View class="gap-0.5">
              <Text class="text-sm font-medium text-foreground">
                {bt("wizard.title")}
              </Text>
              <Text class="text-xs text-ink-secondary">
                {bt("wizard.subtitle")}
              </Text>
            </View>
            <View class="gap-1.5">
              <Each of={BOT_ROLE_PRESETS} key={(p) => p.id}>
                {(preset) => (
                  <Button
                    testID={`bots-empty-preset-${preset().id}`}
                    style={MOTION.press}
                    onPress={() => props.onOpenCreateBot(preset().id)}
                    class="w-full rounded-[10px] border border-border bg-surface hover:bg-tint-field px-2.5 py-2 flex-row items-center gap-2"
                  >
                    <View class="h-7 w-7 rounded-full bg-tint-strong items-center justify-center shrink-0">
                      <Text class="text-xs">{preset().avatarEmoji}</Text>
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-xs font-medium text-foreground truncate">
                        {preset().label}
                      </Text>
                      <Text class="text-[11px] text-ink-tertiary truncate">
                        {preset().description}
                      </Text>
                    </View>
                    <ToneIcon name="chevron-right" size={13} class="tint-ink-tertiary shrink-0" />
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
