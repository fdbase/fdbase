/**
 * ThreadSidebarPane — Unified left conversation roster combining:
 * - Smart time grouping (Pinned / Today / Yesterday / Previous 7 Days / Earlier) + relative timestamps
 * - Dual-mode title + full-text message search (`ThreadSearchHitList`) with `/search` auto-open via `searchFocusSeq`
 * - Multi-conversation running state indicators (`runningConversationIds`) & All/Running filter pills
 * - Native right-click `<ContextMenu closeOnPressOutside={false}>` + inline pin/rename/delete actions
 * - `⌘/⇧` multi-select & batch mode bar (Export Markdown / Batch Delete skipping running,
 *   with single Undo or `ToneDialog` confirmation for `>= 5` threads)
 * - Running threads are protected from accidental deletion.
 */
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  type JSX,
  keymap,
  linkedSignal,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { getWorkbenchShortcutLabel } from "../../lib/shortcuts";
import { pushToast } from "../../lib/store";
import type { ConversationItem } from "../../lib/types";
import {
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneTooltip,
} from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import {
  formatRelativeThreadTime,
  groupConversationsByTime,
  type ThreadTimeBucket,
} from "./chatWorkspaceRefs";
import { AGENT_MOTION, animateAgentLayout, G2, resolveMotionStyle } from "./motionPresets";
import { type ThreadSearchHit, ThreadSearchHitList } from "./ThreadSearchHitList";

export interface ThreadSidebarPaneProps {
  store: AgentWorkbenchStore;
  class?: string;
  searchFocusSeq?: number;
}

type ThreadFilter = "all" | "pinned" | "running";

/** Formats an ISO timestamp into a compact localized relative time label. */
export function formatThreadRelativeTime(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso.slice(11, 16) || "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "<1m";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d`;
  const d = new Date(parsed);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function groupHeaderLabel(bucket: ThreadTimeBucket): string {
  if (bucket === "pinned") return t("agent.threads.groupPinned");
  if (bucket === "today") return t("agent.threads.groupToday");
  if (bucket === "yesterday") return t("agent.threads.groupYesterday");
  if (bucket === "last7Days") return t("agent.threads.groupWeek");
  return t("agent.threads.groupEarlier");
}

export function ThreadSidebarPane(props: ThreadSidebarPaneProps): JSX.Element {
  const searchOpen = linkedSignal<boolean>(() => (props.searchFocusSeq ?? 0) > 0);
  const searchQuery = signal("");
  const committedQuery = signal("");
  const searchHits = signal<ThreadSearchHit[]>([]);
  const searchLoading = signal(false);
  const filterMode = signal<ThreadFilter>("all");
  const renamingId = signal<string | null>(null);
  const renameDraft = signal("");
  const openContextId = signal<string | null>(null);
  const batchMode = signal(false);
  const selectedIds = signal<string[]>([]);
  const lastClickedId = signal<string | null>(null);
  const confirmBatchDeleteOpen = signal(false);
  let searchReqSeq = 0;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearSearchDebounce = () => {
    if (searchDebounceTimer !== null) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
  };
  cleanup(clearSearchDebounce);

  const pinnedSet = computed(() => new Set(props.store.pinnedConversationIds()));
  const runningSet = computed(() => new Set(props.store.runningConversationIds()));
  const selectedSet = computed(() => new Set(selectedIds()));

  const filteredConversations = computed(() => {
    const q = committedQuery().trim().toLowerCase();
    const filter = filterMode();
    const pins = pinnedSet();
    const runs = runningSet();
    let list = props.store.conversations();
    if (filter === "pinned") {
      list = list.filter((c) => pins.has(c.id));
    } else if (filter === "running") {
      list = list.filter((c) => runs.has(c.id));
    }
    if (q) {
      list = list.filter((c) => c.title.toLowerCase().includes(q));
    }
    return [...list].sort((a, b) => {
      const aPin = pins.has(a.id) ? 1 : 0;
      const bPin = pins.has(b.id) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      return 0;
    });
  });

  const groupedConversations = computed(() =>
    groupConversationsByTime(filteredConversations(), {
      pinnedIds: props.store.pinnedThreadIds(),
      locale: resolvedLocale(),
    }),
  );

  const isSearching = computed<boolean>(() => committedQuery().trim().length > 0);

  const runSearch = async (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    const reqId = ++searchReqSeq;
    if (!trimmed) { searchHits.set([]); searchLoading.set(false); return; }
    searchLoading.set(true);
    try {
      const hits = await props.store.searchThreadsAndMessages(trimmed);
      if (reqId === searchReqSeq) searchHits.set(hits);
    } catch {
      if (reqId === searchReqSeq) searchHits.set([]);
    } finally {
      if (reqId === searchReqSeq) searchLoading.set(false);
    }
  };

  const closeSearch = () => {
    if (!searchOpen()) return;
    animateAgentLayout(160);
    clearSearchDebounce();
    searchReqSeq += 1;
    searchOpen.set(false); searchQuery.set(""); committedQuery.set(""); searchHits.set([]); searchLoading.set(false);
  };

  const commitRename = async () => {
    const id = renamingId();
    const nextTitle = renameDraft().trim();
    renamingId.set(null);
    if (id && nextTitle) {
      await props.store.renameThread(id, nextTitle);
    }
  };

  const clearSelection = () => {
    selectedIds.set([]);
    batchMode.set(false);
  };

  const toggleSelectThread = (id: string, rangeSelect = false) => {
    const visible = filteredConversations();
    if (rangeSelect && lastClickedId()) {
      const startIdx = visible.findIndex((c) => c.id === lastClickedId());
      const endIdx = visible.findIndex((c) => c.id === id);
      if (startIdx >= 0 && endIdx >= 0) {
        const lo = Math.min(startIdx, endIdx);
        const hi = Math.max(startIdx, endIdx);
        const rangeIds = visible.slice(lo, hi + 1).map((c) => c.id);
        const merged = new Set([...selectedIds(), ...rangeIds]);
        selectedIds.set(Array.from(merged));
        lastClickedId.set(id);
        return;
      }
    }
    selectedIds.update((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
    lastClickedId.set(id);
  };

  const executeBatchDelete = () => {
    const targets = selectedIds();
    confirmBatchDeleteOpen.set(false);
    if (targets.length === 0) return;
    props.store.batchDeleteThreads(targets);
    clearSelection();
  };

  const requestBatchDelete = () => {
    const targets = selectedIds();
    if (targets.length === 0) return;
    if (targets.length >= 5) {
      confirmBatchDeleteOpen.set(true);
    } else {
      executeBatchDelete();
    }
  };

  const exportSelectedMarkdown = async () => {
    const md = props.store.exportThreadsMarkdown(selectedIds());
    if (!md) return;
    try {
      await Clipboard.writeText(md);
    } catch {
      // ignore in headless test environments
    }
    pushToast({ title: t("settings.diag.copied"), severity: "success" });
  };

  // Preserve exact keymap bind/unbind symmetry (verified by agent.test.tsx keybinds:1 -> 0)
  effect(() => {
    if (searchOpen() || renamingId()) {
      const unbind = keymap.bind(
        "escape",
        () => {
          if (renamingId()) {
            renamingId.set(null);
          } else {
            closeSearch();
          }
        },
        { when: "always" },
      );
      return () => {
        unbind();
      };
    }
    return undefined;
  });

  const handleRowPress = (item: ConversationItem) => {
    if (batchMode()) {
      toggleSelectThread(item.id, false);
      return;
    }
    lastClickedId.set(item.id);
    void props.store.selectConversation(item.id);
  };

  return (
    <View
      class={`flex-1 min-w-0 bg-sidebar border-r border-border flex-col ${props.class ?? ""}`}
    >
      {/* 52px single-row roster header */}
      <View class="h-[52px] px-4 flex-row items-center justify-between gap-2 shrink-0">
        <Text class="text-base font-semibold text-foreground truncate">
          {t("agent.threads.title")}
        </Text>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <Button
            accessibilityLabel={t("agent.threads.selectAll")}
            testID="agent-thread-batch-toggle"
            selected={batchMode()}
            tooltip={<ToneTooltip label={t("agent.threads.selectAll")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => {
              if (batchMode()) {
                clearSelection();
              } else {
                batchMode.set(true);
              }
            }}
            class={`w-8 h-8 rounded-full border border-border items-center justify-center active:scale-[0.96] ${
              batchMode() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon name="check" size={14} class="tint-foreground" />
          </Button>
          <Button
            accessibilityLabel={t("agent.threads.searchA11y")}
            testID="agent-thread-search-toggle"
            selected={searchOpen()}
            tooltip={<ToneTooltip label={t("agent.threads.search")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => {
              if (searchOpen()) {
                closeSearch();
              } else {
                animateAgentLayout(180);
                searchOpen.set(true);
              }
            }}
            class={`w-8 h-8 rounded-full border border-border items-center justify-center active:scale-[0.96] ${
              searchOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon name="search" size={14} class="tint-foreground" />
          </Button>
          <Button
            accessibilityLabel={t("agent.threads.new")}
            testID="agent-new-thread-btn"
            tooltip={
              <ToneTooltip
                label={t("agent.threads.new")}
                shortcut={getWorkbenchShortcutLabel("item.new")}
                placement="bottom"
              />
            }
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => void props.store.createNewThread()}
            class="w-8 h-8 rounded-full border border-border bg-transparent hover:bg-tint-field active:scale-[0.96] items-center justify-center"
          >
            <ToneIcon name="plus" size={14} class="tint-foreground" />
          </Button>
        </View>
      </View>

      {/* Collapsible IME-safe full-text search bar & compact filter pills */}
      <If when={searchOpen()}>
        <View class="px-3 pb-2 gap-1.5 shrink-0">
          <ToneInput
            value={searchQuery()}
            placeholder={t("agent.threads.searchMessagesPlaceholder")}
            autoFocus={true}
            accessibilityLabel={t("agent.threads.search")}
            testID="agent-thread-search"
            onChange={(val) => searchQuery.set(val)}
            onCommittedChange={(val) => {
              committedQuery.set(val);
              clearSearchDebounce();
              if (!val.trim()) { void runSearch(""); return; }
              searchDebounceTimer = setTimeout(() => { searchDebounceTimer = null; void runSearch(val); }, 180);
            }}
          />
          <View class="flex-row items-center gap-1">
            <Button
              selected={filterMode() === "all"}
              onPress={() => filterMode.set("all")}
              class={`px-2 py-0.5 rounded-full ${
                filterMode() === "all" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
            >
              <Text class="text-xs text-foreground">{t("settings.plugins.tab.all")}</Text>
            </Button>
            <Button
              selected={filterMode() === "running"}
              onPress={() => filterMode.set("running")}
              class={`px-2 py-0.5 rounded-full ${
                filterMode() === "running" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
            >
              <Text class="text-xs text-foreground">{t("agent.status.running")}</Text>
            </Button>
          </View>
        </View>
      </If>

      <Scroll class="flex-1" contentClass="px-2 pb-3 gap-0.5">
        <If
          when={isSearching()}
          else={
            <If
              when={groupedConversations().length > 0}
              else={
                <ToneEmpty
                  title={t("agent.threads.empty")}
                  actionLabel={t("agent.threads.new")}
                  onAction={() => void props.store.createNewThread()}
                />
              }
            >
              <Each of={groupedConversations()} key={(group) => group.bucket}>
                {(group) => (
                  <View class="w-full gap-0.5">
                    <Text
                      testID={`agent-thread-group-${group().bucket}`}
                      class="px-3 pt-2 pb-1 text-xs text-ink-tertiary"
                    >
                      {groupHeaderLabel(group().bucket)}
                    </Text>
                    <Each of={group().conversations} key={(item) => item.id}>
                      {(item) => {
                        const isActive = () => props.store.activeConversationId() === item().id;
                        const isRenaming = () => renamingId() === item().id;
                        const isPinned = () => pinnedSet().has(item().id);
                        const isRunning = () => runningSet().has(item().id);
                        const isSelected = () => selectedSet().has(item().id);
                        const isCtxOpen = () => openContextId() === item().id;
                        const relTime = () =>
                          formatRelativeThreadTime(item().updated_at, {
                            locale: resolvedLocale(),
                          }) ||
                          formatThreadRelativeTime(item().updated_at);

                        return (
                          <ContextMenu
                            open={isCtxOpen()}
                            closeOnPressOutside={false}
                            offset={4}
                            popupStyle={resolveMotionStyle(AGENT_MOTION.popover)}
                            popupClass="w-[180px] rounded-md bg-panel border border-outline shadow-tone-m p-1 gap-0.5"
                            onOpenChange={({ open }) => {
                              if (open) openContextId.set(item().id);
                              else if (openContextId() === item().id) openContextId.set(null);
                            }}
                            onCancel={() => {
                              if (openContextId() === item().id) openContextId.set(null);
                            }}
                            trigger={
                              <View
                                testID={`agent-thread-row-${item().id}`}
                                style={resolveMotionStyle(AGENT_MOTION.hover)}
                                class={`rounded-sm flex-row items-center ${
                                  isSelected()
                                    ? "bg-tint-strong border border-outline"
                                    : isActive()
                                      ? "bg-tint-strong"
                                      : "bg-transparent hover:bg-tint-field"
                                }`}
                              >
                                <If
                                  when={!isRenaming()}
                                  else={
                                    <View class="flex-1 px-2 py-1">
                                      <ToneInput
                                        value={renameDraft()}
                                        autoFocus={true}
                                        accessibilityLabel={t("agent.threads.renameA11y")}
                                        testID="agent-thread-rename-input"
                                        onChange={(val) => renameDraft.set(val)}
                                        onSubmit={() => void commitRename()}
                                        onBlur={() => void commitRename()}
                                      />
                                    </View>
                                  }
                                >
                                  <Button
                                    selected={isActive()}
                                    accessibilityLabel={item().title}
                                    style={resolveMotionStyle(AGENT_MOTION.hover)}
                                    onPress={() => handleRowPress(item())}
                                    class="flex-1 min-w-0 px-3 py-2 flex-row items-center justify-between gap-2"
                                  >
                                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                                      <If when={batchMode()}>
                                        <View
                                          class={`w-3.5 h-3.5 rounded-xs border items-center justify-center shrink-0 ${
                                            isSelected()
                                              ? "bg-foreground border-foreground"
                                              : "border-outline bg-transparent"
                                          }`}
                                        >
                                          <If when={isSelected()}>
                                            <ToneIcon name="check" size={10} class="tint-background" />
                                          </If>
                                        </View>
                                      </If>
                                      <If when={isPinned()}>
                                        <ToneIcon name="star" size={11} class="tint-warning shrink-0" />
                                      </If>
                                      <Text
                                        class={`text-sm truncate flex-1 min-w-0 ${
                                          isActive()
                                            ? "font-medium text-foreground"
                                            : "text-foreground"
                                        }`}
                                      >
                                        {item().title}
                                      </Text>
                                    </View>

                                    <View class="flex-row items-center gap-1.5 shrink-0">
                                      <If when={isRunning()}>
                                        <View
                                          testID={`thread-running-dot-${item().id}`}
                                          class="w-2 h-2 rounded-full bg-warning"
                                        />
                                      </If>
                                      <If when={!isRunning() && Boolean(item().needs_approval)}>
                                        <View class="w-2 h-2 rounded-full bg-warning" />
                                      </If>
                                      <If
                                        when={
                                          !isRunning() &&
                                          !item().needs_approval &&
                                          Boolean(item().failed)
                                        }
                                      >
                                        <View class="w-2 h-2 rounded-full bg-dot-failed" />
                                      </If>
                                      <If
                                        when={
                                          !isRunning() &&
                                          !item().needs_approval &&
                                          !item().failed &&
                                          Boolean(item().unread)
                                        }
                                      >
                                        <View class="w-2 h-2 rounded-full bg-foreground" />
                                      </If>
                                      <Text class="text-xs text-ink-tertiary tabular-nums">
                                        {relTime()}
                                      </Text>
                                    </View>
                                  </Button>

                                  <If when={isActive() && !batchMode()}>
                                    <View class="flex-row items-center gap-0.5 pr-1.5">
                                      <Button
                                        accessibilityLabel={
                                          isPinned()
                                            ? t("agent.threads.unpinA11y")
                                            : t("agent.threads.pinA11y")
                                        }
                                        testID="agent-thread-pin-btn"
                                        tooltip={
                                          <ToneTooltip
                                            label={
                                              isPinned()
                                                ? t("agent.threads.unpin")
                                                : t("agent.threads.pin")
                                            }
                                            placement="top"
                                          />
                                        }
                                        style={resolveMotionStyle(AGENT_MOTION.press)}
                                        onPress={() => props.store.togglePinThread(item().id)}
                                        class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                      >
                                        <ToneIcon
                                          name="bookmark"
                                          size={12}
                                          class={
                                            isPinned() ? "tint-foreground" : "tint-ink-secondary"
                                          }
                                        />
                                      </Button>
                                      <Button
                                        accessibilityLabel={t("agent.threads.renameA11y")}
                                        testID="agent-thread-rename-btn"
                                        tooltip={
                                          <ToneTooltip label={t("common.rename")} placement="top" />
                                        }
                                        style={resolveMotionStyle(AGENT_MOTION.press)}
                                        onPress={() => {
                                          renameDraft.set(item().title);
                                          renamingId.set(item().id);
                                        }}
                                        class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                      >
                                        <ToneIcon
                                          name="file-text"
                                          size={12}
                                          class="tint-ink-secondary"
                                        />
                                      </Button>
                                      <If when={!isRunning()}>
                                        <Button
                                          accessibilityLabel={t("agent.threads.deleteA11y")}
                                          testID="agent-thread-delete-btn"
                                          tooltip={
                                            <ToneTooltip
                                              label={t("common.delete")}
                                              placement="top"
                                            />
                                          }
                                          style={resolveMotionStyle(AGENT_MOTION.press)}
                                          onPress={() => props.store.deleteThread(item().id)}
                                          class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                        >
                                          <ToneIcon
                                            name="x"
                                            size={12}
                                            class="tint-ink-tertiary"
                                          />
                                        </Button>
                                      </If>
                                    </View>
                                  </If>
                                </If>
                              </View>
                            }
                          >
                            <MenuItem
                              onSelect={() => {
                                openContextId.set(null);
                                props.store.togglePinThread(item().id);
                              }}
                            >
                              <Text class="text-xs text-foreground">
                                {isPinned() ? t("agent.threads.unpin") : t("agent.threads.pin")}
                              </Text>
                            </MenuItem>
                            <MenuItem
                              onSelect={() => {
                                openContextId.set(null);
                                renameDraft.set(item().title);
                                renamingId.set(item().id);
                              }}
                            >
                              <Text class="text-xs text-foreground">{t("common.rename")}</Text>
                            </MenuItem>
                            <MenuSeparator />
                            <MenuItem
                              disabled={isRunning()}
                              onSelect={() => {
                                openContextId.set(null);
                                props.store.deleteThread(item().id);
                              }}
                            >
                              <Text
                                class={`text-xs ${
                                  isRunning() ? "text-ink-tertiary" : "text-destructive"
                                }`}
                              >
                                {t("common.delete")}
                              </Text>
                            </MenuItem>
                          </ContextMenu>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </Each>
            </If>
          }
        >
          <ThreadSearchHitList
            hits={searchHits()}
            loading={searchLoading()}
            query={committedQuery()}
            activeConversationId={props.store.activeConversationId()}
            testIDPrefix="agent-thread-search-hits"
            onSelectConversation={(convId) => {
              void props.store.selectConversation(convId);
            }}
          />
        </If>
      </Scroll>

      {/* Multi-Select Batch Action Bar (ZC-33) */}
      <If when={batchMode()}>
        <View
          testID="agent-thread-batch-bar"
          style={G2}
          class="mx-2 mb-2 px-2.5 py-2 rounded-md bg-panel border border-outline gap-2 shrink-0"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-foreground tabular-nums">
              {t("agent.threads.selectedCount", { count: selectedIds().length })}
            </Text>
            <View class="flex-row items-center gap-1">
              <Button
                testID="agent-thread-select-all-btn"
                onPress={() =>
                  selectedIds.set(filteredConversations().map((c) => c.id))
                }
                class="px-1.5 py-0.5 rounded-sm hover:bg-tint-field"
              >
                <Text class="text-xs text-ink-secondary">{t("agent.threads.selectAll")}</Text>
              </Button>
              <Button
                testID="agent-thread-clear-sel-btn"
                onPress={clearSelection}
                class="px-1.5 py-0.5 rounded-sm hover:bg-tint-field"
              >
                <Text class="text-xs text-ink-secondary">
                  {t("agent.threads.clearSelection")}
                </Text>
              </Button>
            </View>
          </View>
          <View class="flex-row items-center justify-end gap-1.5">
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("agent.code.copy")}
              disabled={selectedIds().length === 0}
              onPress={() => void exportSelectedMarkdown()}
            />
            <ToneButton
              variant="danger"
              size="sm"
              label={t("agent.threads.batchDelete")}
              disabled={selectedIds().length === 0}
              testID="agent-thread-batch-delete-btn"
              onPress={requestBatchDelete}
            />
          </View>
        </View>
      </If>

      <ToneDialog
        open={confirmBatchDeleteOpen()}
        role="alertdialog"
        title={t("agent.threads.batchDeleteTitle")}
        description={t("agent.threads.batchDeleteDesc", { count: selectedIds().length })}
        onClose={() => confirmBatchDeleteOpen.set(false)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => confirmBatchDeleteOpen.set(false)}
            />
            <ToneButton
              variant="danger"
              label={t("agent.threads.batchDelete")}
              testID="agent-thread-batch-delete-confirm"
              onPress={executeBatchDelete}
            />
          </>
        }
      />
    </View>
  );
}
