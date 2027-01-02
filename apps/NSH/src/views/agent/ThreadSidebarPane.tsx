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
  linkedSignal,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import type { CommConversationItem, CommSubTab } from "../../lib/api/commApi";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  ESCAPE_PRIORITY,
  getWorkbenchShortcutLabel,
  registerEscapeLayer,
} from "../../lib/shortcuts";
import { pushToast } from "../../lib/store";
import type { ConversationItem } from "../../lib/types";
import {
  ToneButton, ToneDialog, ToneEmpty, ToneIcon, ToneInput, ToneSegmented, ToneTooltip,
} from "../../ui";
import { AgentHubSidebarSections } from "./AgentHubSidebarSections";
import type { AgentWorkbenchStore } from "./agentState";
import { formatRelativeThreadTime, groupConversationsByTime, type ThreadTimeBucket } from "./chatWorkspaceRefs";
import { CommContactsSidebar } from "./CommContactsPane";
import { CommFoldedSection, CommTopicsList } from "./CommTopicsPane";
import { AGENT_MOTION, animateAgentLayout, G2, resolveMotionStyle } from "./motionPresets";
import { ThreadRosterRow } from "./ThreadRosterRow";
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
    const supId = props.store.hub.supervisorConversationId();
    const supPinned = props.store.comm.isSupervisorPinned(supId);
    const base = props.store.hub.regularConversations() as CommConversationItem[];
    const supConv = !supPinned && supId
      ? (props.store.conversations() as CommConversationItem[]).find((c) => c.id === supId)
      : undefined;
    let list = (supConv ? [supConv, ...base] : base).filter((c) => !c.muted_folded);
    if (filter === "pinned") {
      list = list.filter((c) => pins.has(c.id) || Boolean(c.pinned));
    } else if (filter === "running") {
      list = list.filter((c) => runs.has(c.id));
    }
    if (q) {
      list = list.filter((c) => c.title.toLowerCase().includes(q));
    }
    return [...list].sort((a, b) => {
      const aPin = pins.has(a.id) || Boolean(a.pinned) ? 1 : 0;
      const bPin = pins.has(b.id) || Boolean(b.pinned) ? 1 : 0;
      return bPin - aPin;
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
    searchOpen.set(false);
    searchQuery.set("");
    committedQuery.set("");
    searchHits.set([]);
    searchLoading.set(false);
    filterMode.set("all");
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
    const md = await props.store.exportThreadsMarkdown(selectedIds());
    if (!md) return;
    try {
      await Clipboard.writeText(md);
    } catch {
      // ignore in headless test environments
    }
    pushToast({ title: t("settings.diag.copied"), severity: "success" });
  };

  // Unified with global 5-layer EscapeDismissStack (eliminates Escape double-fire competition)
  effect(() => {
    if (searchOpen() || renamingId()) {
      const unregister = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
        if (renamingId()) {
          renamingId.set(null);
          return true;
        }
        if (searchOpen()) {
          closeSearch();
          return true;
        }
        return false;
      });
      return () => {
        unregister();
      };
    }
    return undefined;
  });

  const handleRowPress = (item: ConversationItem) => {
    if (batchMode()) {
      toggleSelectThread(item.id, false);
      return;
    }
    props.store.hub.setHubSubMode("chat");
    lastClickedId.set(item.id);
    void props.store.selectConversation(item.id);
  };

  return (
    <View
      class={`flex-1 min-w-0 bg-sidebar border-r border-border flex-col ${props.class ?? ""}`}
    >
      {/* 52px single-row roster header */}
      <View class="h-[52px] px-4 flex-row items-center justify-between gap-2 shrink-0">
        <Text class="text-lg font-medium text-foreground truncate">
          {t("nav.agent")}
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
            onPress={() => {
              props.store.hub.setHubSubMode("chat");
              void props.store.createNewThread();
            }}
            class="w-8 h-8 rounded-full border border-border bg-transparent hover:bg-tint-field active:scale-[0.96] items-center justify-center"
          >
            <ToneIcon name="plus" size={14} class="tint-foreground" />
          </Button>
        </View>
      </View>

      {/* WeChat-style minimal sub-navigation: 消息 | 话题 | 联系人 */}
      <View class="px-3 pb-2 shrink-0">
        <ToneSegmented<CommSubTab>
          size="sm" testID="comm-sub-tabs" accessibilityLabel={t("nav.agent")}
          value={() => props.store.comm.subTab()} onChange={(tab) => props.store.comm.setSubTab(tab)}
          items={[
            { value: "messages", label: t("comm.tab.messages"), testID: "comm-tab-messages" },
            { value: "topics", label: t("comm.tab.topics"), testID: "comm-tab-topics" },
            { value: "contacts", label: t("comm.tab.contacts"), testID: "comm-tab-contacts" },
          ]}
        />
      </View>
      <If when={props.store.comm.subTab() === "topics"}>
        <CommTopicsList comm={props.store.comm} activeConversationId={props.store.activeConversationId()} onSelectTopic={(conv) => handleRowPress(conv)} />
      </If>
      <If when={props.store.comm.subTab() === "contacts"}>
        <CommContactsSidebar comm={props.store.comm} />
      </If>
      <If when={props.store.comm.subTab() === "messages"}>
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
              testID="agent-thread-filter-all"
              selected={filterMode() === "all"}
              onPress={() => filterMode.set("all")}
              class={`px-2.5 py-0.5 rounded-full ${
                filterMode() === "all" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
            >
              <Text class="text-sm text-foreground">{t("settings.plugins.tab.all")}</Text>
            </Button>
            <Button
              testID="agent-thread-filter-running"
              selected={filterMode() === "running"}
              onPress={() => filterMode.set("running")}
              class={`px-2.5 py-0.5 rounded-full ${
                filterMode() === "running" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
            >
              <Text class="text-sm text-foreground">{t("agent.status.running")}</Text>
            </Button>
            <If when={filterMode() !== "all"}>
              <Button
                testID="agent-thread-filter-clear"
                onPress={() => filterMode.set("all")}
                class="px-2 py-0.5 rounded-full hover:bg-tint-field ml-auto"
              >
                <Text class="text-sm text-cobalt">{t("agent.threads.clearFilter")}</Text>
              </Button>
            </If>
          </View>
        </View>
      </If>

      {/* Explicit filter pill when a non-default filter is active while search bar is collapsed */}
      <If when={!searchOpen() && filterMode() !== "all"}>
        <View
          testID="agent-thread-active-filter-bar"
          class="mx-3 mb-1.5 px-2.5 py-1 rounded-sm bg-tint-field flex-row items-center justify-between gap-2 shrink-0"
        >
          <Text class="text-sm text-ink-secondary truncate">{t("agent.threads.filterActive")}</Text>
          <Button
            testID="agent-thread-filter-clear-bar"
            onPress={() => filterMode.set("all")}
            class="px-2 py-0.5 rounded-xs hover:bg-tint-strong shrink-0"
          >
            <Text class="text-sm text-cobalt">{t("agent.threads.clearFilter")}</Text>
          </Button>
        </View>
      </If>

      {/* ADR-0008 §5 + ADR-0012: AI Contact (pinnable by default, freely unpinnable) & Hub sections */}
      <AgentHubSidebarSections
        subMode={props.store.hub.hubSubMode()}
        activeConversationId={props.store.activeConversationId()}
        supervisorConversationId={props.store.hub.supervisorConversationId()}
        supervisorPinned={props.store.comm.isSupervisorPinned(props.store.hub.supervisorConversationId())}
        supervisorRunning={Boolean(props.store.hub.supervisorConversationId() && runningSet().has(props.store.hub.supervisorConversationId()!))}
        supervisorDot={props.store.hub.supervisorDot()}
        needsYouCount={props.store.hub.needsYouCount()}
        needsYouDot={props.store.hub.needsYouDot()}
        workers={props.store.hub.activeWorkers()}
        onOpenSupervisor={() => void props.store.hub.openSupervisor()}
        onUnpinSupervisor={() => {
          const supId = props.store.hub.supervisorConversationId();
          if (supId) void props.store.comm.unpinSupervisor(supId);
        }}
        onOpenNeedsYou={() => void props.store.hub.openNeedsYou()}
        onOpenWorker={(convId) => void props.store.hub.openWorkerConversation(convId)}
        onSelectSubMode={(mode) => props.store.hub.setHubSubMode(mode)}
      />

      <Scroll class="flex-1" contentClass="px-2 pb-3 gap-0.5">
        <If
          when={isSearching()}
          else={
            <If
              when={groupedConversations().length > 0}
              else={
                <If
                  when={filterMode() !== "all"}
                  else={
                    <ToneEmpty
                      title={t("agent.threads.empty")}
                      actionLabel={t("agent.threads.new")}
                      onAction={() => void props.store.createNewThread()}
                    />
                  }
                >
                  <ToneEmpty
                    title={t("agent.threads.noMatch")}
                    actionLabel={t("agent.threads.clearFilter")}
                    onAction={() => filterMode.set("all")}
                  />
                </If>
              }
            >
              <Each of={groupedConversations()} key={(group) => group.bucket}>
                {(group) => (
                  <View class="w-full gap-0.5">
                    <Text
                      testID={`agent-thread-group-${group().bucket}`}
                      class="px-3 pt-2 pb-1 text-sm text-ink-tertiary"
                    >
                      {groupHeaderLabel(group().bucket)}
                    </Text>
                    <Each of={group().conversations} key={(item) => item.id}>
                      {(item) => (
                        <ThreadRosterRow
                          item={item()}
                          active={props.store.activeConversationId() === item().id}
                          renaming={renamingId() === item().id}
                          renameDraft={renameDraft()}
                          pinned={pinnedSet().has(item().id) || Boolean((item() as CommConversationItem).pinned)}
                          folded={Boolean((item() as CommConversationItem).muted_folded)}
                          running={runningSet().has(item().id)}
                          batchMode={batchMode()}
                          selected={selectedSet().has(item().id)}
                          contextOpen={openContextId() === item().id}
                          relativeTime={
                            formatRelativeThreadTime(item().updated_at, {
                              locale: resolvedLocale(),
                            }) || formatThreadRelativeTime(item().updated_at)
                          }
                          onContextOpenChange={(open) => {
                            if (open) openContextId.set(item().id);
                            else if (openContextId() === item().id) openContextId.set(null);
                          }}
                          onPress={() => handleRowPress(item())}
                          onRenameChange={(val) => renameDraft.set(val)}
                          onCommitRename={() => void commitRename()}
                          onStartRename={() => {
                            renameDraft.set(item().title);
                            renamingId.set(item().id);
                          }}
                          onTogglePin={() => void props.store.comm.togglePinConversation(item().id)}
                          onToggleFold={() => void props.store.comm.toggleFoldConversation(item().id)}
                          onDelete={() => props.store.deleteThread(item().id)}
                        />
                      )}
                    </Each>
                  </View>
                )}
              </Each>
              <CommFoldedSection
                comm={props.store.comm}
                activeConversationId={props.store.activeConversationId()}
                onSelectConversation={(conv) => handleRowPress(conv)}
              />
            </If>
          }
        >
          <ThreadSearchHitList
            hits={searchHits()}
            loading={searchLoading()}
            query={committedQuery()}
            activeConversationId={props.store.activeConversationId()}
            testIDPrefix="agent-thread-search-hits"
            onSelectConversation={(convId, hit) => {
              void props.store.jumpToConversationMessage(convId, hit.messageId);
            }}
          />
        </If>
      </Scroll>
      </If>

      {/* Multi-Select Batch Action Bar (ZC-33) */}
      <If when={batchMode()}>
        <View testID="agent-thread-batch-bar" style={G2} class="mx-2 mb-2 px-2.5 py-2 rounded-md bg-panel border border-outline gap-2 shrink-0">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-sm text-foreground tabular-nums">{t("agent.threads.selectedCount", { count: selectedIds().length })}</Text>
            <View class="flex-row items-center gap-1">
              <Button testID="agent-thread-select-all-btn" onPress={() => selectedIds.set(filteredConversations().map((c) => c.id))} class="px-2 py-1 rounded-sm hover:bg-tint-field">
                <Text class="text-base text-ink-secondary">{t("agent.threads.selectAll")}</Text>
              </Button>
              <Button testID="agent-thread-clear-sel-btn" onPress={clearSelection} class="px-2 py-1 rounded-sm hover:bg-tint-field">
                <Text class="text-base text-ink-secondary">{t("agent.threads.clearSelection")}</Text>
              </Button>
            </View>
          </View>
          <View class="flex-row items-center justify-end gap-1.5">
            <ToneButton variant="secondary" size="sm" label={t("agent.code.copy")} disabled={selectedIds().length === 0} onPress={() => void exportSelectedMarkdown()} />
            <ToneButton variant="danger" size="sm" label={t("agent.threads.batchDelete")} disabled={selectedIds().length === 0} testID="agent-thread-batch-delete-btn" onPress={requestBatchDelete} />
          </View>
        </View>
      </If>
      <ToneDialog open={confirmBatchDeleteOpen()} role="alertdialog" title={t("agent.threads.batchDeleteTitle")} description={t("agent.threads.batchDeleteDesc", { count: selectedIds().length })} onClose={() => confirmBatchDeleteOpen.set(false)} footer={
        <>
          <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => confirmBatchDeleteOpen.set(false)} />
          <ToneButton variant="danger" label={t("agent.threads.batchDelete")} testID="agent-thread-batch-delete-confirm" onPress={executeBatchDelete} />
        </>
      } />
    </View>
  );
}
