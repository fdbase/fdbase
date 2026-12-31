/**
 * ThreadSidebarPane — Codync-aligned 264px left conversation roster:
 * - Single 52px header (Title + circular outline Search toggle & New `+` icon buttons)
 * - Smooth `animateAgentLayout(180)` search reveal with `Esc` dismiss
 * - Inline IME-safe rename + reversible delete-with-Undo
 */
import { computed, effect, type JSX, keymap, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { ToneEmpty, ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import { AGENT_MOTION, animateAgentLayout } from "./motionPresets";

export interface ThreadSidebarPaneProps {
  store: AgentWorkbenchStore;
}

export function ThreadSidebarPane(props: ThreadSidebarPaneProps): JSX.Element {
  const searchOpen = signal(false);
  const searchQuery = signal("");
  const committedQuery = signal("");
  const renamingId = signal<string | null>(null);
  const renameDraft = signal("");

  const filteredConversations = computed(() => {
    const q = committedQuery().trim().toLowerCase();
    const list = props.store.conversations();
    if (!q) return list;
    return list.filter((c) => c.title.toLowerCase().includes(q));
  });

  const closeSearch = () => {
    if (!searchOpen()) return;
    animateAgentLayout(160);
    searchOpen.set(false);
    searchQuery.set("");
    committedQuery.set("");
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

      {/* Collapsible IME-safe search bar */}
      <If when={searchOpen()}>
        <View class="px-3 pb-2">
          <ToneInput
            value={searchQuery()}
            placeholder={t("agent.threads.searchPlaceholder")}
            autoFocus={true}
            accessibilityLabel={t("agent.threads.search")}
            testID="agent-thread-search"
            onChange={(val) => searchQuery.set(val)}
            onCommittedChange={(val) => committedQuery.set(val)}
          />
        </View>
      </If>

      <Scroll class="flex-1" contentClass="px-2 pb-3 gap-0.5">
        <If
          when={filteredConversations().length > 0}
          else={
            <ToneEmpty
              title={committedQuery() ? t("agent.threads.noMatch") : t("agent.threads.empty")}
              actionLabel={committedQuery() ? undefined : t("agent.threads.new")}
              onAction={committedQuery() ? undefined : () => void props.store.createNewThread()}
            />
          }
        >
          <Each of={filteredConversations()} key={(item) => item.id}>
            {(item) => {
              const isActive = () => props.store.activeConversationId() === item().id;
              const isRenaming = () => renamingId() === item().id;
              return (
                <View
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
                        <If when={!item().needs_approval && !item().failed && Boolean(item().unread)}>
                          <View class="w-2 h-2 rounded-full bg-foreground" />
                        </If>
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {item().updated_at.slice(11, 16) || ""}
                        </Text>
                      </View>
                    </Button>
                    <If when={isActive()}>
                      <View class="flex-row items-center gap-0.5 pr-1.5">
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
        </If>
      </Scroll>
    </View>
  );
}
