/**
 * ThreadSidebarPane — Upgraded conversation roster for Agent Workbench (`ZC-08`, `ZC-14`, `ZC-25`, `ZC-33`):
 * - Rich status priority: `needs_approval` (amber dot) > `running` (30Hz monochrome spinner via
 *   `runningConversationIds`) > `failed` (red dot) > `unread` (ink dot)
 * - Localized relative time (zero raw UTC slicing) + Pinned / Today / Yesterday / Last 7 Days / Earlier groups
 * - Non-selected Hover quick actions + native `<ContextMenu>` (Pin, Rename, Export Markdown, Delete — disabled while running)
 * - `⌘`-toggle & `⇧`-range multi-select + batch mode toggle + single-line bottom batch bar
 *   (Pin, Merge-Export Markdown, Batch Delete skipping running threads + 6s Undo Toast; `>=5` confirms via `ToneDialog`)
 * - Registers in `EscapeDismissStack` layer 2 (search/rename) and layer 3 (multi-select clear)
 * - Zero Emoji, minimum `text-xs`, fill-only surfaces, full zh/en bilingual copy.
 */
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  type JSX,
  keymap,
  linkedSignal,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { registerEscapeDismiss } from "../../lib/shortcuts";
import { pushToast, toastUndo, windowActive } from "../../lib/store";
import type { ConversationItem } from "../../lib/types";
import {
  createRestrainedSpinMotion,
  G2,
  MOTION,
  resolveMotionStyle,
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
import { animateAgentLayout } from "./motionPresets";
import { type ThreadSearchHit, ThreadSearchHitList } from "./ThreadSearchHitList";

export const BATCH_DELETE_DIALOG_THRESHOLD = 5;

export interface ThreadSidebarPaneProps {
  store: AgentWorkbenchStore;
  searchFocusSeq?: number;
  onRequestCollapse?: () => void;
}

type ExtendedThreadStore = AgentWorkbenchStore & {
  runningConversationIds?: () => ReadonlySet<string> | readonly string[];
  exportConversationsMarkdown?: (ids: readonly string[]) => Promise<string>;
  batchDeleteThreads?: (ids: readonly string[]) => Promise<{ deletedIds: string[]; skippedRunningIds: string[] }>;
};

export interface BatchSelectionResult {
  nextSelected: string[];
  nextAnchorId: string | null;
}

/** Pure `⌘`-toggle & `⇧`-range multi-selection helper for `ThreadSidebarPane` (`ZC-33`). */
export function applyThreadBatchSelection(params: {
  orderedIds: readonly string[];
  currentSelected: readonly string[];
  clickedId: string;
  anchorId: string | null;
  shiftKey: boolean;
  metaOrCtrlKey: boolean;
  batchMode: boolean;
}): BatchSelectionResult {
  const { orderedIds, currentSelected, clickedId, anchorId, shiftKey, metaOrCtrlKey, batchMode } = params;
  const currentSet = new Set(currentSelected);

  if (shiftKey && anchorId && orderedIds.includes(anchorId) && orderedIds.includes(clickedId)) {
    const a = orderedIds.indexOf(anchorId);
    const b = orderedIds.indexOf(clickedId);
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    for (let i = start; i <= end; i += 1) {
      currentSet.add(orderedIds[i]);
    }
    return { nextSelected: Array.from(currentSet), nextAnchorId: anchorId };
  }

  if (metaOrCtrlKey || batchMode) {
    if (currentSet.has(clickedId)) {
      currentSet.delete(clickedId);
    } else {
      currentSet.add(clickedId);
    }
    return { nextSelected: Array.from(currentSet), nextAnchorId: clickedId };
  }

  return { nextSelected: [], nextAnchorId: clickedId };
}

function groupHeaderLabel(bucket: ThreadTimeBucket): string {
  if (bucket === "pinned") return t("agent.threads.groupPinned");
  if (bucket === "today") return t("agent.threads.groupToday");
  if (bucket === "yesterday") return t("agent.threads.groupYesterday");
  if (bucket === "last7Days") return t("agent.threads.groupWeek");
  return t("agent.threads.groupEarlier");
}

function RunningThreadSpinner(): JSX.Element {
  const spin = createRestrainedSpinMotion({ duration: 1100 });

  effect(() => {
    if (windowActive() && !reduceMotion()) {
      spin.start();
    } else {
      spin.stop();
    }
  });

  cleanup(() => {
    spin.stop();
  });

  return (
    <View style={spin.style} class="w-3.5 h-3.5 items-center justify-center shrink-0">
      <ToneIcon name="refresh-cw" size={11} class="tint-foreground" />
    </View>
  );
}

async function copyMarkdownSafe(text: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(text);
    } else if (typeof Clipboard.write === "function") {
      await Clipboard.write({ text });
    }
  } catch {
    // Ignore clipboard unavailability in headless tests.
  }
}

export function ThreadSidebarPane(props: ThreadSidebarPaneProps): JSX.Element {
  const searchOpen = linkedSignal<boolean>(() => (props.searchFocusSeq ?? 0) > 0);
  const searchQuery = signal("");
  const committedQuery = signal("");
  const searchHits = signal<ThreadSearchHit[]>([]);
  const searchLoading = signal(false);
  const renamingId = signal<string | null>(null);
  const renameDraft = signal("");

  // ZC-33 Multi-select & Batch Mode state
  const batchMode = signal(false);
  const selectedIds = signal<string[]>([]);
  const anchorId = signal<string | null>(null);
  const batchDeleteConfirmOpen = signal(false);
  let lastModifiers = { platform: false, control: false, shift: false };
  let searchReqSeq = 0;

  const isEn = () => resolvedLocale() === "en";
  const extStore = () => props.store as ExtendedThreadStore;

  const runningIdSet = computed<Set<string>>(() => {
    const set = new Set<string>();
    const raw = extStore().runningConversationIds?.();
    if (raw) {
      for (const id of raw) set.add(id);
    }
    if (props.store.streaming()) {
      const activeId = props.store.activeConversationId();
      if (activeId) set.add(activeId);
    }
    return set;
  });

  const groupedConversations = computed(() =>
    groupConversationsByTime(props.store.conversations(), {
      pinnedIds: props.store.pinnedThreadIds(),
      locale: resolvedLocale(),
    }),
  );

  const orderedVisibleIds = computed<string[]>(() => {
    const out: string[] = [];
    for (const grp of groupedConversations()) {
      for (const conv of grp.conversations) out.push(conv.id);
    }
    return out;
  });

  const selectedSet = computed<Set<string>>(() => new Set(selectedIds()));
  const isMultiSelectActive = computed<boolean>(() => batchMode() || selectedIds().length > 0);
  const isSearching = computed<boolean>(() => committedQuery().trim().length > 0);

  const runSearch = async (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    const reqId = ++searchReqSeq;
    if (!trimmed) {
      searchHits.set([]);
      searchLoading.set(false);
      return;
    }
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
    searchReqSeq += 1;
    searchOpen.set(false);
    searchQuery.set("");
    committedQuery.set("");
    searchHits.set([]);
    searchLoading.set(false);
  };

  const clearSelection = () => {
    batchMode.set(false);
    selectedIds.set([]);
    anchorId.set(null);
    batchDeleteConfirmOpen.set(false);
  };

  const commitRename = async () => {
    const id = renamingId();
    const nextTitle = renameDraft().trim();
    renamingId.set(null);
    if (id && nextTitle) {
      await props.store.renameThread(id, nextTitle);
    }
  };

  const handleDeleteSingle = (id: string) => {
    if (runningIdSet().has(id)) {
      pushToast({
        title: isEn()
          ? "Cannot delete a running conversation"
          : "无法删除正在运行中的对话",
        severity: "warning",
      });
      return;
    }
    props.store.deleteThread(id);
    selectedIds.update((list) => list.filter((x) => x !== id));
  };

  const handleExportSingle = async (item: ConversationItem) => {
    if (props.store.activeConversationId() === item.id) {
      await props.store.exportActiveConversationMarkdown();
      return;
    }
    const md = `# ${item.title}\n\n> ${formatRelativeThreadTime(item.updated_at, { locale: resolvedLocale() })}\n`;
    await copyMarkdownSafe(md);
    pushToast({ title: t("agent.header.exportedToast"), severity: "neutral" });
  };

  const handleBatchPin = () => {
    const ids = selectedIds();
    if (ids.length === 0) return;
    const pinnedNow = new Set(props.store.pinnedThreadIds());
    const allPinned = ids.every((id) => pinnedNow.has(id));
    for (const id of ids) {
      const isPinned = pinnedNow.has(id);
      if (allPinned ? isPinned : !isPinned) {
        props.store.togglePinThread(id);
      }
    }
    pushToast({
      title: isEn()
        ? allPinned
          ? `Unpinned ${ids.length} conversations`
          : `Pinned ${ids.length} conversations`
        : allPinned
          ? `已取消置顶 ${ids.length} 条对话`
          : `已置顶 ${ids.length} 条对话`,
      severity: "neutral",
    });
  };

  const handleBatchExport = async () => {
    const ids = selectedIds();
    if (ids.length === 0) return;
    const customExport = extStore().exportConversationsMarkdown;
    if (customExport) {
      const md = await customExport(ids);
      await copyMarkdownSafe(md);
    } else {
      const byId = new Map(props.store.conversations().map((c) => [c.id, c]));
      const chunks: string[] = [];
      for (const id of ids) {
        const conv = byId.get(id);
        if (!conv) continue;
        chunks.push(
          `# ${conv.title}\n\n- ID: \`${conv.id}\`\n- Updated: ${conv.updated_at}`,
        );
      }
      await copyMarkdownSafe(`${chunks.join("\n\n---\n\n")}\n`);
    }
    pushToast({
      title: isEn()
        ? `Exported ${ids.length} conversations as Markdown`
        : `已合并导出 ${ids.length} 条对话 Markdown`,
      severity: "neutral",
    });
  };

  const executeBatchDelete = () => {
    const running = runningIdSet();
    const ids = selectedIds();
    const deletableIds = ids.filter((id) => !running.has(id));
    const skippedCount = ids.length - deletableIds.length;

    batchDeleteConfirmOpen.set(false);
    if (deletableIds.length === 0) {
      pushToast({
        title: isEn()
          ? "Skipped running conversations; nothing deleted"
          : "运行中的对话受保护，未执行删除",
        severity: "warning",
      });
      return;
    }

    const snapshot = [...props.store.conversations()];
    const deletedSet = new Set(deletableIds);
    const customBatchDelete = extStore().batchDeleteThreads;
    if (customBatchDelete) {
      void customBatchDelete(deletableIds);
    } else {
      props.store.conversations.update((list) => list.filter((c) => !deletedSet.has(c.id)));
      for (const id of deletableIds) {
        props.store.deleteThread(id);
      }
    }

    clearSelection();

    const desc =
      skippedCount > 0
        ? isEn()
          ? `Skipped ${skippedCount} running conversation(s)`
          : `已自动跳过 ${skippedCount} 条运行中的对话`
        : undefined;

    toastUndo(
      isEn()
        ? `Deleted ${deletableIds.length} conversation(s)`
        : `已删除 ${deletableIds.length} 条对话`,
      () => {
        props.store.conversations.set(snapshot);
      },
      desc,
    );
  };

  const requestBatchDelete = () => {
    const running = runningIdSet();
    const deletableCount = selectedIds().filter((id) => !running.has(id)).length;
    if (deletableCount === 0) {
      pushToast({
        title: isEn()
          ? "Running conversations cannot be deleted"
          : "运行中的对话无法删除",
        severity: "warning",
      });
      return;
    }
    if (deletableCount >= BATCH_DELETE_DIALOG_THRESHOLD) {
      batchDeleteConfirmOpen.set(true);
      return;
    }
    executeBatchDelete();
  };

  const handleRowPress = (item: ConversationItem) => {
    const shiftKey = lastModifiers.shift;
    const metaOrCtrlKey = lastModifiers.platform || lastModifiers.control;
    lastModifiers = { platform: false, control: false, shift: false };

    if (shiftKey || metaOrCtrlKey || batchMode()) {
      const res = applyThreadBatchSelection({
        orderedIds: orderedVisibleIds(),
        currentSelected: selectedIds(),
        clickedId: item.id,
        anchorId: anchorId(),
        shiftKey,
        metaOrCtrlKey,
        batchMode: batchMode(),
      });
      selectedIds.set(res.nextSelected);
      anchorId.set(res.nextAnchorId);
      return;
    }

    anchorId.set(item.id);
    void props.store.selectConversation(item.id);
  };

  // EscapeDismissStack Layer 2 (search/rename) & Layer 3 (multi-select)
  const unregisterEscL2 = registerEscapeDismiss(
    2,
    () => {
      if (renamingId()) {
        renamingId.set(null);
        return true;
      }
      if (searchOpen()) {
        closeSearch();
        return true;
      }
      return false;
    },
    "agent-thread-sidebar-l2",
  );

  const unregisterEscL3 = registerEscapeDismiss(
    3,
    () => {
      if (isMultiSelectActive()) {
        clearSelection();
        return true;
      }
      return false;
    },
    "agent-thread-sidebar-l3",
  );

  cleanup(() => {
    unregisterEscL2();
    unregisterEscL3();
  });

  // Local Escape binding while search or inline rename is open (works in standalone test harnesses & cleans up to 0)
  effect(() => {
    if (!searchOpen() && !renamingId()) return;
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
  });

  const deletableBatchCount = computed<number>(() => {
    const running = runningIdSet();
    return selectedIds().filter((id) => !running.has(id)).length;
  });

  return (
    <View
      testID="agent-thread-sidebar"
      class="w-full h-full min-w-[200px] bg-sidebar flex-col"
    >
      {/* 52px Single-Row Roster Header */}
      <View class="h-[52px] px-3.5 flex-row items-center justify-between gap-2 shrink-0">
        <Text class="text-base font-semibold text-foreground truncate">
          {t("agent.threads.title")}
        </Text>
        <View class="flex-row items-center gap-1 shrink-0">
          <Button
            accessibilityLabel={isEn() ? "Batch select conversations" : "批量管理对话"}
            testID="agent-thread-batch-toggle"
            selected={batchMode()}
            tooltip={
              <ToneTooltip
                label={isEn() ? "Batch manage" : "批量管理"}
                placement="bottom"
              />
            }
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => {
              if (batchMode()) {
                clearSelection();
              } else {
                batchMode.set(true);
              }
            }}
            class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
              batchMode() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon name="check-square" size={14} class="tint-foreground" />
          </Button>
          <Button
            accessibilityLabel={t("agent.threads.searchA11y")}
            testID="agent-thread-search-toggle"
            selected={searchOpen()}
            tooltip={<ToneTooltip label={t("agent.threads.search")} placement="bottom" />}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => {
              if (searchOpen()) {
                closeSearch();
              } else {
                animateAgentLayout(180);
                searchOpen.set(true);
              }
            }}
            class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
              searchOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon name="search" size={14} class="tint-foreground" />
          </Button>
          <Button
            accessibilityLabel={t("agent.threads.new")}
            testID="agent-new-thread-btn"
            tooltip={<ToneTooltip label={t("agent.threads.new")} shortcut="⌘N" placement="bottom" />}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => void props.store.createNewThread()}
            class="w-7 h-7 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.96] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon name="plus" size={14} class="tint-foreground" />
          </Button>
        </View>
      </View>

      {/* Collapsible IME-safe Search Bar */}
      <If when={searchOpen()}>
        <View class="px-3 pb-2 shrink-0">
          <ToneInput
            value={searchQuery()}
            placeholder={t("agent.threads.searchMessagesPlaceholder")}
            autoFocus={true}
            accessibilityLabel={t("agent.threads.search")}
            testID="agent-thread-search"
            onChange={(val) => searchQuery.set(val)}
            onCommittedChange={(val) => {
              committedQuery.set(val);
              void runSearch(val);
            }}
          />
        </View>
      </If>

      <Scroll class="flex-1 min-h-0" contentClass="px-2 pb-3 gap-0.5">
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
                      class="px-3 pt-2 pb-1 text-xs font-medium text-ink-tertiary"
                    >
                      {groupHeaderLabel(group().bucket)}
                    </Text>
                    <Each of={group().conversations} key={(item) => item.id}>
                      {(item) => {
                        const isActive = () => props.store.activeConversationId() === item().id;
                        const isRenaming = () => renamingId() === item().id;
                        const isPinned = () => props.store.pinnedThreadIds().includes(item().id);
                        const isRunning = () => runningIdSet().has(item().id);
                        const isChecked = () => selectedSet().has(item().id);
                        const relTime = () =>
                          formatRelativeThreadTime(item().updated_at, {
                            locale: resolvedLocale(),
                          });

                        return (
                          <ContextMenu
                            popupStyle={resolveMotionStyle(MOTION.popover)}
                            popupClass="w-[188px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-1 gap-0.5"
                            trigger={
                              <View
                                testID={`agent-thread-row-${item().id}`}
                                onMouseUp={(ev) => {
                                  lastModifiers = {
                                    platform: ev.modifiers.platform,
                                    control: ev.modifiers.control,
                                    shift: ev.modifiers.shift,
                                  };
                                }}
                                style={resolveMotionStyle(MOTION.hover)}
                                class={`group rounded-[8px] flex-row items-center ${
                                  isChecked()
                                    ? "bg-accent"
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
                                    style={resolveMotionStyle(MOTION.hover)}
                                    onPress={() => handleRowPress(item())}
                                    class="flex-1 min-w-0 px-2.5 py-2 flex-row items-center justify-between gap-2 focus-visible:outline-2 focus-visible:outline-ring rounded-[8px]"
                                  >
                                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                                      <If when={isMultiSelectActive()}>
                                        <View
                                          testID={`agent-thread-check-${item().id}`}
                                          style={G2}
                                          class={`w-4 h-4 rounded-[4px] items-center justify-center shrink-0 ${
                                            isChecked()
                                              ? "bg-primary"
                                              : "bg-tint-field"
                                          }`}
                                        >
                                          <If when={isChecked()}>
                                            <ToneIcon
                                              name="check"
                                              size={10}
                                              class="tint-primary-foreground"
                                            />
                                          </If>
                                        </View>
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

                                    {/* Status Priority: needs_approval > running > failed > unread */}
                                    <View class="flex-row items-center gap-1.5 shrink-0">
                                      <If when={Boolean(item().needs_approval)}>
                                        <View
                                          testID={`agent-thread-status-approval-${item().id}`}
                                          class="w-2 h-2 rounded-full bg-warning shrink-0"
                                        />
                                      </If>
                                      <If when={!item().needs_approval && isRunning()}>
                                        <RunningThreadSpinner />
                                      </If>
                                      <If
                                        when={
                                          !item().needs_approval &&
                                          !isRunning() &&
                                          Boolean(item().failed)
                                        }
                                      >
                                        <View
                                          testID={`agent-thread-status-failed-${item().id}`}
                                          class="w-2 h-2 rounded-full bg-dot-failed shrink-0"
                                        />
                                      </If>
                                      <If
                                        when={
                                          !item().needs_approval &&
                                          !isRunning() &&
                                          !item().failed &&
                                          Boolean(item().unread)
                                        }
                                      >
                                        <View
                                          testID={`agent-thread-status-unread-${item().id}`}
                                          class="w-2 h-2 rounded-full bg-foreground shrink-0"
                                        />
                                      </If>
                                      <If when={Boolean(relTime())}>
                                        <Text class="text-xs text-ink-tertiary tabular-nums">
                                          {relTime()}
                                        </Text>
                                      </If>
                                    </View>
                                  </Button>

                                  {/* Quick Actions (visible on active row OR hover/focus-within on inactive rows) */}
                                  <If when={!isMultiSelectActive()}>
                                    <View
                                      class={`flex-row items-center gap-0.5 pr-1 shrink-0 ${
                                        isActive()
                                          ? "opacity-100"
                                          : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
                                      }`}
                                    >
                                      <Button
                                        accessibilityLabel={
                                          isPinned()
                                            ? t("agent.threads.unpinA11y")
                                            : t("agent.threads.pinA11y")
                                        }
                                        testID={
                                          isActive()
                                            ? "agent-thread-pin-btn"
                                            : `agent-thread-pin-${item().id}`
                                        }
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
                                        style={resolveMotionStyle(MOTION.press)}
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
                                        testID={
                                          isActive()
                                            ? "agent-thread-rename-btn"
                                            : `agent-thread-rename-${item().id}`
                                        }
                                        tooltip={
                                          <ToneTooltip label={t("common.rename")} placement="top" />
                                        }
                                        style={resolveMotionStyle(MOTION.press)}
                                        onPress={() => {
                                          renameDraft.set(item().title);
                                          renamingId.set(item().id);
                                        }}
                                        class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                      >
                                        <ToneIcon
                                          name="pencil"
                                          size={12}
                                          class="tint-ink-secondary"
                                        />
                                      </Button>
                                      <Button
                                        disabled={isRunning()}
                                        accessibilityLabel={t("agent.threads.deleteA11y")}
                                        testID={
                                          isActive()
                                            ? "agent-thread-delete-btn"
                                            : `agent-thread-delete-${item().id}`
                                        }
                                        tooltip={
                                          <ToneTooltip
                                            label={
                                              isRunning()
                                                ? isEn()
                                                  ? "Stop run before deleting"
                                                  : "运行中暂不可删除"
                                                : t("common.delete")
                                            }
                                            placement="top"
                                          />
                                        }
                                        style={resolveMotionStyle(MOTION.press)}
                                        onPress={() => handleDeleteSingle(item().id)}
                                        class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                      >
                                        <ToneIcon
                                          name="x"
                                          size={12}
                                          class={
                                            isRunning()
                                              ? "tint-ink-tertiary"
                                              : "tint-ink-secondary"
                                          }
                                        />
                                      </Button>
                                    </View>
                                  </If>
                                </If>
                              </View>
                            }
                          >
                            <MenuItem
                              onSelect={() => props.store.togglePinThread(item().id)}
                              class="px-2.5 py-1.5 rounded-[8px] flex-row items-center gap-2 hover:bg-tint-field"
                            >
                              <ToneIcon name="bookmark" size={13} class="tint-ink-secondary" />
                              <Text class="text-xs text-foreground">
                                {isPinned() ? t("agent.threads.unpin") : t("agent.threads.pin")}
                              </Text>
                            </MenuItem>
                            <MenuItem
                              onSelect={() => {
                                renameDraft.set(item().title);
                                renamingId.set(item().id);
                              }}
                              class="px-2.5 py-1.5 rounded-[8px] flex-row items-center gap-2 hover:bg-tint-field"
                            >
                              <ToneIcon name="pencil" size={13} class="tint-ink-secondary" />
                              <Text class="text-xs text-foreground">{t("common.rename")}</Text>
                            </MenuItem>
                            <MenuItem
                              onSelect={() => void handleExportSingle(item())}
                              class="px-2.5 py-1.5 rounded-[8px] flex-row items-center gap-2 hover:bg-tint-field"
                            >
                              <ToneIcon name="file-text" size={13} class="tint-ink-secondary" />
                              <Text class="text-xs text-foreground">
                                {t("agent.header.exportMarkdown")}
                              </Text>
                            </MenuItem>
                            <MenuSeparator class="h-[1px] bg-border my-1" />
                            <MenuItem
                              destructive={true}
                              disabled={isRunning()}
                              onSelect={() => handleDeleteSingle(item().id)}
                              class="px-2.5 py-1.5 rounded-[8px] flex-row items-center gap-2 hover:bg-tint-field"
                            >
                              <ToneIcon
                                name="trash-2"
                                size={13}
                                class={isRunning() ? "tint-ink-tertiary" : "tint-destructive"}
                              />
                              <Text
                                class={`text-xs ${
                                  isRunning() ? "text-ink-tertiary" : "text-destructive"
                                }`}
                              >
                                {isRunning()
                                  ? isEn()
                                    ? "Running (cannot delete)"
                                    : "运行中（不可删除）"
                                  : t("common.delete")}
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

      {/* Single-Line Floating Batch Action Bar (ZC-33) */}
      <If when={selectedIds().length > 0}>
        <View
          testID="agent-thread-batch-bar"
          class="px-2.5 py-2 border-t border-border bg-panel flex-row flex-wrap items-center justify-between gap-1.5 shrink-0"
        >
          <Text class="text-xs font-medium text-foreground tabular-nums">
            {isEn()
              ? `${selectedIds().length} selected`
              : `已选 ${selectedIds().length} 项`}
          </Text>
          <View class="flex-row items-center gap-1 shrink-0">
            <Button
              testID="agent-thread-batch-pin"
              accessibilityLabel={t("agent.threads.pin")}
              tooltip={<ToneTooltip label={t("agent.threads.pin")} placement="top" />}
              style={resolveMotionStyle(MOTION.press)}
              onPress={handleBatchPin}
              class="h-7 w-7 rounded-[8px] bg-tint-field hover:bg-tint-strong items-center justify-center"
            >
              <ToneIcon name="bookmark" size={13} class="tint-foreground" />
            </Button>
            <Button
              testID="agent-thread-batch-export"
              accessibilityLabel={t("agent.header.exportMarkdown")}
              tooltip={
                <ToneTooltip
                  label={isEn() ? "Merge-export Markdown" : "合并导出 Markdown"}
                  placement="top"
                />
              }
              style={resolveMotionStyle(MOTION.press)}
              onPress={() => void handleBatchExport()}
              class="h-7 w-7 rounded-[8px] bg-tint-field hover:bg-tint-strong items-center justify-center"
            >
              <ToneIcon name="file-text" size={13} class="tint-foreground" />
            </Button>
            <Button
              testID="agent-thread-batch-delete"
              accessibilityLabel={t("common.delete")}
              tooltip={<ToneTooltip label={t("common.delete")} placement="top" />}
              style={resolveMotionStyle(MOTION.press)}
              onPress={requestBatchDelete}
              class="h-7 w-7 rounded-[8px] bg-tint-field hover:bg-tint-strong items-center justify-center"
            >
              <ToneIcon name="trash-2" size={13} class="tint-destructive" />
            </Button>
            <Button
              testID="agent-thread-batch-cancel"
              accessibilityLabel={t("common.cancel")}
              style={resolveMotionStyle(MOTION.press)}
              onPress={clearSelection}
              class="h-7 w-7 rounded-[8px] bg-transparent hover:bg-tint-field items-center justify-center"
            >
              <ToneIcon name="x" size={13} class="tint-ink-secondary" />
            </Button>
          </View>
        </View>
      </If>

      {/* Irreversible Batch Delete Confirmation (`>= 5` threads) */}
      <ToneDialog
        open={batchDeleteConfirmOpen()}
        role="alertdialog"
        testID="agent-thread-batch-delete-dialog"
        title={isEn() ? "Delete Selected Conversations?" : "确认批量删除对话？"}
        description={
          isEn()
            ? `This will remove ${deletableBatchCount()} conversation(s). Active running threads are automatically skipped, and you can undo for 6 seconds.`
            : `将删除 ${deletableBatchCount()} 条对话（正在运行的对话会自动跳过），删除后 6 秒内支持撤销。`
        }
        onClose={() => batchDeleteConfirmOpen.set(false)}
        footer={
          <View class="flex-row flex-wrap items-center justify-end gap-2">
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("common.cancel")}
              testID="agent-thread-batch-delete-cancel"
              onPress={() => batchDeleteConfirmOpen.set(false)}
            />
            <ToneButton
              variant="danger"
              size="sm"
              label={t("common.delete")}
              testID="agent-thread-batch-delete-confirm"
              onPress={executeBatchDelete}
            />
          </View>
        }
      />
    </View>
  );
}
