/**
 * commHubStore — Reactive controller for ADR-0012 Unified Communication Hub:
 * sub-tabs, server-synced pinning/folding, topics & participants, contacts/bindings/merge,
 * and right-side Thread drawer with `public` / `internal_only` guardrails.
 */
import { batch, computed, type Signal, signal } from "nsh";
import {
  addChannelBinding, addConversationParticipant, type CommChatMessage,
  type CommConversationItem, type CommIdentityKind, type CommIdentityView,
  type CommSubTab, type ConversationParticipantView, createCommIdentity,
  type CreateCommIdentityRequest, createTopicConversation, deleteChannelBinding,
  getMessageThread, listCommIdentities, listConversationParticipants,
  mergeCommIdentities, type MessageVisibility, type ParticipantRole,
  patchConversationComm, postThreadMessage, removeConversationParticipant,
  type ThreadViewResponse, updateCommIdentity, type UpdateCommIdentityRequest,
  type UpsertChannelBindingRequest,
} from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { ChatMessage, ConversationItem } from "../../lib/types";
import { writePinnedThreadIds } from "./agentEdgeReducer";

export interface CommHubStoreContext {
  conversations: Signal<ConversationItem[]>; activeConversationId: Signal<string>;
  pinnedConversationIds: Signal<string[]>; selectConversation: (id: string) => Promise<void>;
  createNewThread: (title?: string) => Promise<ConversationItem | null>; onSwitchToChatMode: () => void;
}

export function createCommHubStore(ctx: CommHubStoreContext) {
  const subTab = signal<CommSubTab>("messages");
  const foldedExpanded = signal(false);
  const unpinnedSupervisorIds = signal<string[]>([]);
  const identities = signal<CommIdentityView[]>([]);
  const loadingIdentities = signal(false);
  const selectedIdentityId = signal<string | null>(null);
  const selectedDirectoryKey = signal<string | null>(null);
  const participantsOpen = signal(false);
  const participantsConvId = signal<string | null>(null);
  const participants = signal<ConversationParticipantView[]>([]);
  const loadingParticipants = signal(false);
  const participantCounts = signal<Record<string, number>>({});
  const activeThreadRoot = signal<CommChatMessage | null>(null);
  const threadData = signal<ThreadViewResponse | null>(null);
  const loadingThread = signal(false);
  const sendingThread = signal(false);
  const threadVisibility = signal<MessageVisibility>("public");

  const topicConversations = computed<CommConversationItem[]>(() =>
    (ctx.conversations() as CommConversationItem[]).filter((c) => c.space_kind === "topic"),
  );
  const groupConversations = computed<CommConversationItem[]>(() =>
    (ctx.conversations() as CommConversationItem[]).filter((c) => c.space_kind === "group"),
  );
  const foldedConversations = computed<CommConversationItem[]>(() =>
    (ctx.conversations() as CommConversationItem[]).filter((c) => Boolean(c.muted_folded)),
  );
  const selectedIdentity = computed<CommIdentityView | null>(() => {
    const id = selectedIdentityId();
    const list = identities();
    return (id ? list.find((i) => i.id === id) : null) ?? list[0] ?? null;
  });
  const activeParticipantCount = computed<number | null>(() => {
    const c = participantCounts()[ctx.activeConversationId()];
    return typeof c === "number" && c > 0 ? c : null;
  });

  const patchConvLocal = (id: string, patch: Partial<CommConversationItem>) =>
    ctx.conversations.update((list) => list.map((c) => (c.id === id ? ({ ...c, ...patch } as CommConversationItem) : c)));

  const loadIdentities = async () => {
    const sid = activeSpaceId();
    if (!sid) return;
    loadingIdentities.set(true);
    try {
      const list = await listCommIdentities(sid);
      identities.set(list);
      if (!selectedIdentityId() && list.length > 0) selectedIdentityId.set(list[0].id);
      if (!selectedDirectoryKey() && list.length > 0) selectedDirectoryKey.set(`identity:${list[0].id}`);
    } catch { /* fallback for older backends */ } finally { loadingIdentities.set(false); }
  };

  const setSubTab = (tab: CommSubTab) => {
    subTab.set(tab);
    if (tab === "contacts" && identities().length === 0) void loadIdentities();
  };

  const isSupervisorPinned = (id: string | null): boolean => !id || !unpinnedSupervisorIds().includes(id);

  const unpinSupervisor = async (id: string) => {
    if (!id) return;
    unpinnedSupervisorIds.update((prev) => (prev.includes(id) ? prev : [...prev, id]));
    batch(() => {
      patchConvLocal(id, { pinned: false });
      ctx.pinnedConversationIds.update((prev) => { const next = prev.filter((x) => x !== id); writePinnedThreadIds(next); return next; });
    });
    try { await patchConversationComm(id, { pinned: false }); } catch { /* keep local state */ }
  };

  const togglePinConversation = async (id: string) => {
    const cur = (ctx.conversations() as CommConversationItem[]).find((c) => c.id === id);
    const isSup = cur?.conversation_kind === "supervisor";
    const nextPinned = isSup ? !isSupervisorPinned(id) : !(Boolean(cur?.pinned) || ctx.pinnedConversationIds().includes(id));
    if (isSup && !nextPinned) { await unpinSupervisor(id); return; }
    if (nextPinned) unpinnedSupervisorIds.update((prev) => prev.filter((x) => x !== id));
    batch(() => {
      patchConvLocal(id, { pinned: nextPinned });
      ctx.pinnedConversationIds.update((prev) => {
        const next = nextPinned ? [id, ...prev.filter((x) => x !== id)] : prev.filter((x) => x !== id);
        writePinnedThreadIds(next);
        return next;
      });
    });
    try { patchConvLocal(id, await patchConversationComm(id, { pinned: nextPinned })); } catch { /* keep local state */ }
  };

  const toggleFoldConversation = async (id: string) => {
    const cur = (ctx.conversations() as CommConversationItem[]).find((c) => c.id === id);
    const nextFolded = !Boolean(cur?.muted_folded);
    patchConvLocal(id, { muted_folded: nextFolded });
    try { patchConvLocal(id, await patchConversationComm(id, { muted_folded: nextFolded })); } catch { /* keep optimistic state */ }
  };

  const createGroup = async (title: string, memberIds: string[]): Promise<CommConversationItem | null> => {
    const clean = title.trim();
    if (!clean) return null;
    const created = await ctx.createNewThread(clean);
    if (!created) return null;
    let conv: CommConversationItem = { ...(created as CommConversationItem), space_kind: "group" };
    try { conv = await patchConversationComm(created.id, { space_kind: "group" }); } catch { /* keep optimistic */ }
    patchConvLocal(created.id, { space_kind: "group", title: conv.title || clean });
    if (memberIds.length > 0) {
      const idMap = new Map(identities().map((i) => [i.id, i]));
      await Promise.all(memberIds.map((m) => addConversationParticipant(created.id, m, idMap.get(m)?.kind === "agent" ? "agent" : "member").catch(() => undefined)));
      participantCounts.update((p) => ({ ...p, [created.id]: memberIds.length }));
    }
    ctx.onSwitchToChatMode(); subTab.set("messages"); await ctx.selectConversation(created.id);
    return conv;
  };

  const createTopic = async (title: string, slug?: string): Promise<CommConversationItem | null> => {
    const clean = title.trim();
    if (!clean) return null;
    try {
      const created = await createTopicConversation(activeSpaceId(), clean, slug);
      ctx.conversations.update((list) => [created, ...list.filter((c) => c.id !== created.id)]);
      ctx.onSwitchToChatMode();
      await ctx.selectConversation(created.id);
      return created;
    } catch (err) {
      pushToast({ title: t("agent.err.createThreadFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
      return null;
    }
  };

  const createIdentity = async (req: CreateCommIdentityRequest): Promise<CommIdentityView | null> => {
    const sid = activeSpaceId();
    if (!sid || !req.display_name.trim()) return null;
    const created = await createCommIdentity(sid, { ...req, display_name: req.display_name.trim() });
    identities.update((prev) => [created, ...prev.filter((i) => i.id !== created.id)]);
    selectedIdentityId.set(created.id); selectedDirectoryKey.set(`identity:${created.id}`);
    return created;
  };

  const updateIdentity = async (id: string, req: UpdateCommIdentityRequest): Promise<CommIdentityView | null> => {
    const sid = activeSpaceId();
    if (!sid) return null;
    const updated = await updateCommIdentity(sid, id, req);
    identities.update((prev) => prev.map((i) => (i.id === id ? updated : i)));
    pushToast({ title: t("comm.contacts.saved"), severity: "success" });
    return updated;
  };

  const addBinding = async (identityId: string, req: UpsertChannelBindingRequest) => {
    const sid = activeSpaceId();
    if (!sid || !req.external_handle.trim()) return;
    const binding = await addChannelBinding(sid, identityId, { ...req, external_handle: req.external_handle.trim() });
    identities.update((prev) => prev.map((i) => (i.id === identityId ? { ...i, channel_bindings: [...i.channel_bindings, binding] } : i)));
  };

  const removeBinding = async (identityId: string, bindingId: string) => {
    const sid = activeSpaceId();
    if (!sid) return;
    await deleteChannelBinding(sid, identityId, bindingId);
    identities.update((prev) => prev.map((i) => (i.id === identityId ? { ...i, channel_bindings: i.channel_bindings.filter((b) => b.id !== bindingId) } : i)));
  };

  const mergeIdentity = async (targetId: string, sourceId: string): Promise<CommIdentityView | null> => {
    const sid = activeSpaceId();
    if (!sid || targetId === sourceId) return null;
    const merged = await mergeCommIdentities(sid, targetId, sourceId);
    identities.update((prev) => prev.filter((i) => i.id !== sourceId).map((i) => (i.id === targetId ? merged : i)));
    selectedIdentityId.set(merged.id); selectedDirectoryKey.set(`identity:${merged.id}`);
    pushToast({ title: t("comm.contacts.merged"), severity: "success" });
    return merged;
  };

  const startChatWithIdentity = async (identity: CommIdentityView) => {
    const created = await ctx.createNewThread(identity.display_name);
    if (!created) return;
    void addConversationParticipant(created.id, identity.id, identity.kind === "agent" ? "agent" : "member").catch(() => undefined);
    ctx.onSwitchToChatMode();
    subTab.set("messages");
  };

  const refreshParticipantCount = async (cid: string) => {
    if (!cid) return;
    try { const l = await listConversationParticipants(cid); participantCounts.update((p) => ({ ...p, [cid]: l.length })); } catch { /* ignore */ }
  };

  const openParticipants = async (conversationId: string) => {
    if (!conversationId) return;
    participantsConvId.set(conversationId);
    participantsOpen.set(true);
    loadingParticipants.set(true);
    try {
      const [list] = await Promise.all([
        listConversationParticipants(conversationId).catch(() => [] as ConversationParticipantView[]),
        identities().length === 0 ? loadIdentities() : Promise.resolve(),
      ]);
      participants.set(list);
      participantCounts.update((p) => ({ ...p, [conversationId]: list.length }));
    } finally { loadingParticipants.set(false); }
  };

  const addParticipant = async (identityId: string, role?: ParticipantRole) => {
    const convId = participantsConvId();
    if (!convId || !identityId) return;
    const added = await addConversationParticipant(convId, identityId, role);
    participants.update((prev) => {
      const next = [...prev.filter((p) => p.identity_id !== added.identity_id), added];
      participantCounts.update((c) => ({ ...c, [convId]: next.length }));
      return next;
    });
  };

  const removeParticipant = async (identityId: string) => {
    const convId = participantsConvId();
    if (!convId) return;
    await removeConversationParticipant(convId, identityId);
    participants.update((prev) => {
      const next = prev.filter((p) => p.identity_id !== identityId);
      participantCounts.update((c) => ({ ...c, [convId]: next.length }));
      return next;
    });
  };

  const openThread = async (rootMessage: ChatMessage) => {
    const convId = rootMessage.conversation_id || ctx.activeConversationId();
    const commRoot = rootMessage as CommChatMessage;
    activeThreadRoot.set(commRoot);
    threadData.set({ conversation_id: convId, root_message: commRoot, replies: [], reply_count: 0 });
    if (!convId) return;
    loadingThread.set(true);
    try {
      const view = await getMessageThread(convId, rootMessage.id);
      if (activeThreadRoot()?.id === rootMessage.id) threadData.set(view);
    } catch { /* keep local root fallback */ } finally { loadingThread.set(false); }
  };

  const sendThreadReply = async (content: string): Promise<boolean> => {
    const clean = content.trim();
    const root = activeThreadRoot();
    const convId = root?.conversation_id || ctx.activeConversationId();
    if (!clean || !root || !convId) return false;
    sendingThread.set(true);
    try {
      const res = await postThreadMessage(convId, root.id, { content: clean, visibility: threadVisibility(), protocol: "native" });
      threadData.update((prev) => prev
        ? { ...prev, replies: [...prev.replies, res.message], reply_count: prev.replies.length + 1, effective_ceiling: res.effective_ceiling ?? prev.effective_ceiling }
        : { conversation_id: convId, root_message: root, replies: [res.message], reply_count: 1, effective_ceiling: res.effective_ceiling });
      return true;
    } catch (err) {
      pushToast({ title: t("agent.err.execFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
      return false;
    } finally { sendingThread.set(false); }
  };

  return {
    subTab, foldedExpanded, unpinnedSupervisorIds, identities, loadingIdentities, selectedIdentityId, selectedDirectoryKey,
    participantsOpen, participantsConvId, participants, loadingParticipants, participantCounts, activeParticipantCount,
    activeThreadRoot, threadData, loadingThread, sendingThread, threadVisibility,
    topicConversations, groupConversations, foldedConversations, selectedIdentity, setSubTab,
    toggleFoldedExpanded: () => foldedExpanded.update((v) => !v), isSupervisorPinned, unpinSupervisor,
    togglePinConversation, toggleFoldConversation, createGroup, createTopic, loadIdentities, createIdentity,
    updateIdentity, addBinding, removeBinding, mergeIdentity, startChatWithIdentity, refreshParticipantCount, openParticipants,
    closeParticipants: () => participantsOpen.set(false), addParticipant, removeParticipant, openThread,
    closeThread: () => { activeThreadRoot.set(null); threadData.set(null); },
    setThreadVisibility: (vis: MessageVisibility) => threadVisibility.set(vis), sendThreadReply,
  };
}

export type CommHubStore = ReturnType<typeof createCommHubStore>;
export type { CommIdentityKind };
