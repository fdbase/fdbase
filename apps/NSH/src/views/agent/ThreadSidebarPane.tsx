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
  computed,
  effect,
  type JSX,
  Scroll,
  signal,
  View,
} from "nsh";
import { resolveSingleDotState, type SingleDotState } from "../../lib/agentHubTypes";
import type { CommConversationItem } from "../../lib/api/commApi";
import { resolvedLocale, t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import type { ConversationItem } from "../../lib/types";
import { ToneEmpty } from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import { CommContactsSidebar } from "./CommContactsPane";
import { CommListTopBar } from "./CommListTopBar";
import { CommFoldedSection, CommTopicsList } from "./CommTopicsPane";
import { formatWeChatShortTime, ThreadRosterRow } from "./ThreadRosterRow";
import { type ThreadSearchHit, ThreadSearchHitList } from "./ThreadSearchHitList";

export interface ThreadSidebarPaneProps {
  store: AgentWorkbenchStore;
  class?: string;
  searchFocusSeq?: number;
}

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

const updatedAtMs = (conv: ConversationItem): number => {
  const ts = Date.parse(conv.updated_at || "");
  return Number.isFinite(ts) ? ts : 0;
};

export function ThreadSidebarPane(props: ThreadSidebarPaneProps): JSX.Element {
  const searchQuery = signal("");
  const committedQuery = signal("");
  const searchHits = signal<ThreadSearchHit[]>([]);
  const searchLoading = signal(false);
  const renamingId = signal<string | null>(null);
  const renameDraft = signal("");
  const openContextId = signal<string | null>(null);
  const topicCreateOpen = signal(false);
  const contactCreateOpen = signal(false);
  let searchReqSeq = 0;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearSearchDebounce = () => {
    if (searchDebounceTimer !== null) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
  };
  cleanup(clearSearchDebounce);

  const pinnedSet = computed(() => new Set(props.store.pinnedConversationIds()));
  const runningSet = computed(() => new Set(props.store.runningConversationIds()));
  const workerById = computed(() => new Map(props.store.hub.activeWorkers().map((w) => [w.conversation.id, w])));

  const isPinnedConv = (c: CommConversationItem): boolean => {
    const supId = props.store.hub.supervisorConversationId();
    if ((supId && c.id === supId) || c.conversation_kind === "supervisor") return props.store.comm.isSupervisorPinned(c.id);
    return pinnedSet().has(c.id) || Boolean(c.pinned);
  };

  const partitionedMessages = computed(() => {
    const supId = props.store.hub.supervisorConversationId();
    const map = new Map<string, CommConversationItem>();
    for (const c of props.store.conversations() as CommConversationItem[]) map.set(c.id, c);
    const supConv = props.store.hub.supervisor()?.conversation as CommConversationItem | undefined;
    if (supConv && !map.has(supConv.id)) map.set(supConv.id, supConv);
    for (const w of props.store.hub.activeWorkers()) if (!map.has(w.conversation.id)) map.set(w.conversation.id, w.conversation as CommConversationItem);
    const pinned: CommConversationItem[] = [];
    const regular: CommConversationItem[] = [];
    for (const item of map.values()) { if (!item.muted_folded) (isPinnedConv(item) ? pinned : regular).push(item); }
    const byTime = (a: CommConversationItem, b: CommConversationItem) => {
      const aSup = (supId && a.id === supId) || a.conversation_kind === "supervisor" ? 1 : 0;
      const bSup = (supId && b.id === supId) || b.conversation_kind === "supervisor" ? 1 : 0;
      if (aSup !== bSup && isPinnedConv(a) && isPinnedConv(b)) return bSup - aSup;
      return updatedAtMs(b) - updatedAtMs(a);
    };
    pinned.sort(byTime);
    regular.sort(byTime);
    return { pinned, regular };
  });

  const isSearching = computed<boolean>(() => props.store.comm.subTab() === "messages" && committedQuery().trim().length > 0);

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
    clearSearchDebounce();
    searchReqSeq += 1;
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

  // Unified with global 5-layer EscapeDismissStack (eliminates Escape double-fire competition)
  effect(() => {
    if (searchQuery().length > 0 || renamingId()) {
      const unregister = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
        if (renamingId()) {
          renamingId.set(null);
          return true;
        }
        if (searchQuery().length > 0) {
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
    props.store.hub.setHubSubMode("chat");
    void props.store.selectConversation(item.id);
  };

  const resolvePreview = (item: CommConversationItem): string => {
    const w = workerById().get(item.id);
    if (w) return w.blocked_reason || w.executor?.compute_node_id || (w.status === "blocked" ? (resolvedLocale() === "zh-CN" ? "等待处理" : "Blocked") : (resolvedLocale() === "zh-CN" ? "执行中…" : "Running…"));
    if (item.last_message_preview?.trim()) return item.last_message_preview.trim();
    if (props.store.activeConversationId() === item.id) return props.store.messages()[props.store.messages().length - 1]?.content?.trim() ?? "";
    return "";
  };

  const resolveDot = (item: CommConversationItem): SingleDotState => {
    const supId = props.store.hub.supervisorConversationId();
    if ((supId && item.id === supId) || item.conversation_kind === "supervisor") return props.store.hub.supervisorDot();
    const w = workerById().get(item.id);
    return resolveSingleDotState({
      dot_priority: w?.dot_priority, attention_dot: item.attention_dot,
      needs_approval: item.needs_approval, blocked: w?.status === "blocked", failed: item.failed, unread: item.unread,
    });
  };

  const renderRow = (item: CommConversationItem) => {
    const supId = props.store.hub.supervisorConversationId();
    const isSup = (Boolean(supId) && item.id === supId) || item.conversation_kind === "supervisor";
    return (
      <ThreadRosterRow
        item={item} active={props.store.hub.hubSubMode() === "chat" && props.store.activeConversationId() === item.id}
        renaming={renamingId() === item.id} renameDraft={renameDraft()} pinned={isPinnedConv(item)}
        folded={Boolean(item.muted_folded)} running={runningSet().has(item.id)} isSupervisor={isSup}
        previewText={resolvePreview(item)} dotOverride={resolveDot(item)} contextOpen={openContextId() === item.id}
        relativeTime={formatWeChatShortTime(item.updated_at)}
        onContextOpenChange={(open) => { if (open) openContextId.set(item.id); else if (openContextId() === item.id) openContextId.set(null); }}
        onPress={() => handleRowPress(item)} onRenameChange={(val) => renameDraft.set(val)}
        onCommitRename={() => void commitRename()} onStartRename={() => { renameDraft.set(item.title); renamingId.set(item.id); }}
        onTogglePin={() => void props.store.comm.togglePinConversation(item.id)}
        onToggleFold={() => void props.store.comm.toggleFoldConversation(item.id)} onDelete={() => props.store.deleteThread(item.id)}
      />
    );
  };

  const hasMessages = () => partitionedMessages().pinned.length > 0 || partitionedMessages().regular.length > 0 || props.store.comm.foldedConversations().length > 0;

  return (
    <View testID="comm-list-column" class={`flex-1 min-w-0 bg-sidebar border-r border-border flex-col ${props.class ?? ""}`}>
      <CommListTopBar
        mode={props.store.comm.subTab()} comm={props.store.comm} query={searchQuery()}
        autoFocusSearch={(props.searchFocusSeq ?? 0) > 0} onQueryChange={(v) => searchQuery.set(v)}
        onQueryCommitted={(v) => {
          committedQuery.set(v);
          if (props.store.comm.subTab() !== "messages") return;
          clearSearchDebounce();
          if (!v.trim()) { void runSearch(""); return; }
          searchDebounceTimer = setTimeout(() => { searchDebounceTimer = null; void runSearch(v); }, 180);
        }}
        onClearQuery={closeSearch}
        onNewChat={() => { props.store.comm.setSubTab("messages"); props.store.hub.setHubSubMode("chat"); void props.store.createNewThread(); }}
        onNewTopic={() => { props.store.comm.setSubTab("topics"); topicCreateOpen.set(true); }}
        onAddContact={() => { props.store.comm.setSubTab("contacts"); contactCreateOpen.set(true); }}
      />
      <If when={props.store.comm.subTab() === "topics"}>
        <CommTopicsList comm={props.store.comm} activeConversationId={props.store.activeConversationId()} query={searchQuery()} createOpen={topicCreateOpen()} onCreateOpenChange={(v) => topicCreateOpen.set(v)} onSelectTopic={(c) => handleRowPress(c)} />
      </If>
      <If when={props.store.comm.subTab() === "contacts"}>
        <CommContactsSidebar comm={props.store.comm} bots={props.store.bots()} query={searchQuery()} createOpen={contactCreateOpen()} onCreateOpenChange={(v) => contactCreateOpen.set(v)} />
      </If>
      <If when={props.store.comm.subTab() === "messages"}>
        <Scroll class="flex-1" contentClass="pb-3">
          <If when={isSearching()} else={
            <If when={hasMessages()} else={<ToneEmpty title={t("agent.threads.empty")} actionLabel={t("agent.threads.new")} onAction={() => void props.store.createNewThread()} />}>
              <If when={partitionedMessages().pinned.length > 0}>
                <View testID="comm-pinned-section" class="w-full bg-tint-group">
                  <Each of={partitionedMessages().pinned} key={(item) => item.id}>{(item) => renderRow(item())}</Each>
                </View>
              </If>
              <Each of={partitionedMessages().regular} key={(item) => item.id}>{(item) => renderRow(item())}</Each>
              <CommFoldedSection comm={props.store.comm} activeConversationId={props.store.activeConversationId()} onSelectConversation={(c) => handleRowPress(c)} />
            </If>
          }>
            <View class="px-2 pt-2">
              <ThreadSearchHitList hits={searchHits()} loading={searchLoading()} query={committedQuery()} activeConversationId={props.store.activeConversationId()} testIDPrefix="agent-thread-search-hits" onSelectConversation={(convId, hit) => { props.store.hub.setHubSubMode("chat"); void props.store.jumpToConversationMessage(convId, hit.messageId); }} />
            </View>
          </If>
        </Scroll>
      </If>
    </View>
  );
}
