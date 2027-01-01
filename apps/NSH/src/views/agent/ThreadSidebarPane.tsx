/**
 * ThreadSidebarPane — Codync-aligned 264px left conversation roster:
 * - Single 52px header (Title + circular outline Search toggle & New `+` icon buttons)
 * - Smart time grouping (Pinned / Today / Yesterday / Previous 7 Days / Earlier) + relative timestamps
 * - Dual-mode title + full-text message search (`ThreadSearchHitList`) with `/search` auto-open via `searchFocusSeq`
 * - Inline IME-safe rename, pin/unpin toggle, and reversible delete-with-Undo
 */
import { computed, effect, type JSX, keymap, linkedSignal, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { ToneEmpty, ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import {
  formatRelativeThreadTime,
  groupConversationsByTime,
  type ThreadTimeBucket,
} from "./chatWorkspaceRefs";
import { AGENT_MOTION, animateAgentLayout } from "./motionPresets";
import { type ThreadSearchHit, ThreadSearchHitList } from "./ThreadSearchHitList";

export interface ThreadSidebarPaneProps {
  store: AgentWorkbenchStore;
  searchFocusSeq?: number;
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
  const renamingId = signal<string | null>(null);
  const renameDraft = signal("");
  let searchReqSeq = 0;

  const groupedConversations = computed(() =>
    groupConversationsByTime(props.store.conversations(), {
      pinnedIds: props.store.pinnedThreadIds(),
      locale: resolvedLocale(),
    }),
  );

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
      if (reqId === searchReqSeq) {
        searchHits.set(hits);
      }
    } catch {
      if (reqId === searchReqSeq) {
        searchHits.set([]);
      }
    } finally {
      if (reqId === searchReqSeq) {
        searchLoading.set(false);
      }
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

  const commitRename = async () => {
    const id = renamingId();
    const nextTitle = renameDraft().trim();
    renamingId.set(null);
    if (id && nextTitle) {
      await props.store.renameThread(id, nextTitle);
    }
  };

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

  return (
    <View class="w-[264px] bg-sidebar border-r border-border flex-col shrink-0">
      {/* 52px Codync single-row roster header */}
      <View class="h-[52px] px-4 flex-row items-center justify-between gap-2">
        <Text class="text-base font-semibold text-foreground">{t("agent.threads.title")}</Text>
        <View class="flex-row items-center gap-1.5">
          <Button
            accessibilityLabel={t("agent.threads.searchA11y")}
            testID="agent-thread-search-toggle"
            selected={searchOpen()}
            tooltip={<ToneTooltip label={t("agent.threads.search")} placement="bottom" />}
            style={AGENT_MOTION.press}
            onPress={() => {
              if (searchOpen()) {
                closeSearch();
              } else {
                animateAgentLayout(180);
                searchOpen.set(true);
              }
            }}
            class={`w-8 h-8 rounded-full border border-border items-center justify-center active:scale-[0.96] ${searchOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
          >
            <ToneIcon name="search" size={14} class="tint-foreground" />
          </Button>
          <Button
            accessibilityLabel={t("agent.threads.new")}
            testID="agent-new-thread-btn"
            tooltip={<ToneTooltip label={t("agent.threads.new")} shortcut="⌘N" placement="bottom" />}
            style={AGENT_MOTION.press}
            onPress={() => void props.store.createNewThread()}
            class="w-8 h-8 rounded-full border border-border bg-transparent hover:bg-tint-field active:scale-[0.96] items-center justify-center"
          >
            <ToneIcon name="plus" size={14} class="tint-foreground" />
          </Button>
        </View>
      </View>

      {/* Collapsible IME-safe full-text search bar */}
      <If when={searchOpen()}>
        <View class="px-3 pb-2">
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
                      class="px-3 pt-2 pb-1 text-[11px] text-ink-tertiary"
                    >
                      {groupHeaderLabel(group().bucket)}
                    </Text>
                    <Each of={group().conversations} key={(item) => item.id}>
                      {(item) => {
                        const isActive = () => props.store.activeConversationId() === item().id;
                        const isRenaming = () => renamingId() === item().id;
                        const isPinned = () => props.store.pinnedThreadIds().includes(item().id);
                        const relTime = () =>
                          formatRelativeThreadTime(item().updated_at, {
                            locale: resolvedLocale(),
                          }) ||
                          item().updated_at.slice(11, 16) ||
                          "";
                        return (
                          <View
                            testID={`agent-thread-row-${item().id}`}
                            style={AGENT_MOTION.hover}
                            class={`rounded-[8px] flex-row items-center ${isActive() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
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
                                style={AGENT_MOTION.hover}
                                onPress={() => void props.store.selectConversation(item().id)}
                                class="flex-1 min-w-0 px-3 py-2 flex-row items-center justify-between gap-2"
                              >
                                <Text
                                  class={`text-sm truncate flex-1 min-w-0 ${isActive() ? "font-medium text-foreground" : "text-foreground"}`}
                                >
                                  {item().title}
                                </Text>
                                <View class="flex-row items-center gap-1.5 shrink-0">
                                  <If when={Boolean(item().needs_approval)}>
                                    <View class="w-2 h-2 rounded-full bg-warning" />
                                  </If>
                                  <If when={!item().needs_approval && Boolean(item().failed)}>
                                    <View class="w-2 h-2 rounded-full bg-dot-failed" />
                                  </If>
                                  <If
                                    when={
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
                              <If when={isActive()}>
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
                                    style={AGENT_MOTION.press}
                                    onPress={() => props.store.togglePinThread(item().id)}
                                    class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                  >
                                    <ToneIcon
                                      name="bookmark"
                                      size={12}
                                      class={isPinned() ? "tint-foreground" : "tint-ink-secondary"}
                                    />
                                  </Button>
                                  <Button
                                    accessibilityLabel={t("agent.threads.renameA11y")}
                                    testID="agent-thread-rename-btn"
                                    tooltip={<ToneTooltip label={t("common.rename")} placement="top" />}
                                    style={AGENT_MOTION.press}
                                    onPress={() => {
                                      renameDraft.set(item().title);
                                      renamingId.set(item().id);
                                    }}
                                    class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                  >
                                    <ToneIcon name="file-text" size={12} class="tint-ink-secondary" />
                                  </Button>
                                  <Button
                                    accessibilityLabel={t("agent.threads.deleteA11y")}
                                    testID="agent-thread-delete-btn"
                                    tooltip={<ToneTooltip label={t("common.delete")} placement="top" />}
                                    style={AGENT_MOTION.press}
                                    onPress={() => props.store.deleteThread(item().id)}
                                    class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                                  >
                                    <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
                                  </Button>
                                </View>
                              </If>
                            </If>
                          </View>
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
    </View>
  );
}
