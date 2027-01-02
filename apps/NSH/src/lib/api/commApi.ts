/**
 * Typed HTTP API client and DTOs for ADR-0012 Unified Communication Hub (P1a/P1b).
 * Aligned 1:1 with `server/crates/fdbase-proto/src/dto/comm.rs` & `routes/comm.rs`.
 */
import { apiClient } from "../api";
import { normalizeServerChatMessage } from "../chatApiHelpers";
import { t } from "../i18n";
import type { ChatMessage, ConversationItem } from "../types";

export type CommSubTab = "messages" | "topics" | "contacts";
export type CommIdentityKind = "internal" | "external" | "agent";
export type CommProtocol = "native" | "email" | "plugin_channel";
export type CommSpaceKind = "direct" | "group" | "topic";
export type ParticipantRole = "owner" | "admin" | "member" | "agent";
export type MessageVisibility = "public" | "internal_only";

export interface CommConversationItem extends ConversationItem {
  space_kind?: CommSpaceKind; topic_slug?: string | null;
  pinned?: boolean; muted_folded?: boolean; agent_name?: string; last_message_preview?: string;
}
export interface CommChatMessage extends ChatMessage {
  sender_identity_id?: string | null; thread_root_id?: string | null;
  protocol?: CommProtocol; adapter_id?: string; visibility?: MessageVisibility; external_message_id?: string | null;
}
export interface CommChannelBindingView {
  id: string; org_id: string; space_id: string; identity_id: string; protocol: CommProtocol;
  adapter_id: string; external_handle: string; display_label: string; is_primary: boolean;
  metadata_json: Record<string, unknown>; created_at: string;
}
export interface CommIdentityView {
  id: string; org_id: string; space_id: string; kind: CommIdentityKind; display_name: string;
  avatar_url?: string | null; bio: string; user_id?: string | null; bot_id?: string | null;
  plugin_id?: string | null; ai_profile_json: Record<string, unknown>;
  channel_bindings: CommChannelBindingView[]; created_at: string; updated_at: string;
}
export interface UpsertChannelBindingRequest {
  protocol: CommProtocol; adapter_id?: string; external_handle: string;
  display_label?: string; is_primary?: boolean; metadata_json?: Record<string, unknown>;
}
export interface CreateCommIdentityRequest {
  kind: CommIdentityKind; display_name: string; avatar_url?: string | null; bio?: string;
  user_id?: string | null; bot_id?: string | null; plugin_id?: string | null;
  ai_profile_json?: Record<string, unknown>; channel_bindings?: UpsertChannelBindingRequest[];
}
export interface UpdateCommIdentityRequest {
  display_name?: string; avatar_url?: string | null; bio?: string;
  bot_id?: string | null; plugin_id?: string | null; ai_profile_json?: Record<string, unknown>;
}
export interface ConversationParticipantView {
  conversation_id: string; identity_id: string; org_id: string; space_id: string;
  member_role: ParticipantRole; joined_at: string; last_read_at?: string | null;
  display_name: string; identity_kind: CommIdentityKind; avatar_url?: string | null;
  user_id?: string | null; bot_id?: string | null; plugin_id?: string | null;
}
export interface PostCommMessageRequest {
  content: string; sender_identity_id?: string | null; reply_to_id?: string | null;
  protocol?: CommProtocol; adapter_id?: string; visibility?: MessageVisibility;
  external_message_id?: string | null; metadata_json?: Record<string, unknown>;
}
export interface ThreadViewResponse {
  conversation_id: string; root_message: CommChatMessage;
  replies: CommChatMessage[]; reply_count: number; effective_ceiling?: string;
}
export interface CommMessageResponse {
  message: CommChatMessage; effective_ceiling?: string; allow_always_stripped?: boolean;
}
export interface UpdateConversationCommRequest {
  title?: string; space_kind?: CommSpaceKind; topic_slug?: string | null; pinned?: boolean; muted_folded?: boolean;
}

const enc = (value: string): string => encodeURIComponent(value);
const parseSpaceKind = (raw: unknown): CommSpaceKind => (raw === "group" || raw === "topic" ? raw : "direct");
const parseProtocol = (raw: unknown): CommProtocol => (raw === "email" || raw === "plugin_channel" ? raw : "native");
const parseVisibility = (raw: unknown): MessageVisibility => (raw === "internal_only" ? "internal_only" : "public");

export function normalizeCommConversation(raw: Record<string, unknown>, fallbackSpaceId: string): CommConversationItem {
  return {
    id: String(raw.id ?? ""), space_id: String(raw.space_id ?? fallbackSpaceId),
    title: String(raw.title ?? t("common.unnamedConversation")), bot_id: (raw.bot_id as string | null) ?? null,
    conversation_kind: typeof raw.conversation_kind === "string" ? raw.conversation_kind : "standard",
    parent_conversation_id: (raw.parent_conversation_id as string | null) ?? null,
    worker_status: (raw.worker_status as string | null) ?? null, batch_id: (raw.batch_id as string | null) ?? null,
    active_executor: (raw.active_executor as Record<string, unknown> | null) ?? null,
    attention_dot: (raw.attention_dot as ConversationItem["attention_dot"]) ?? null,
    unread: Boolean(raw.unread), needs_approval: Number(raw.pending_approval_count ?? 0) > 0 || Boolean(raw.needs_approval),
    failed: Boolean(raw.failed), updated_at: String(raw.last_message_at ?? raw.updated_at ?? raw.created_at ?? ""),
    space_kind: parseSpaceKind(raw.space_kind), topic_slug: typeof raw.topic_slug === "string" ? raw.topic_slug : null,
    pinned: Boolean(raw.pinned), muted_folded: Boolean(raw.muted_folded),
    agent_name: typeof raw.agent_name === "string" ? raw.agent_name : undefined,
    last_message_preview: typeof raw.last_message_preview === "string" ? raw.last_message_preview : undefined,
  };
}

export function normalizeCommMessage(raw: Record<string, unknown>, conversationId: string): CommChatMessage {
  return {
    ...normalizeServerChatMessage(raw, conversationId),
    sender_identity_id: typeof raw.sender_identity_id === "string" ? raw.sender_identity_id : null,
    thread_root_id: typeof raw.thread_root_id === "string" ? raw.thread_root_id : null,
    protocol: parseProtocol(raw.protocol), adapter_id: typeof raw.adapter_id === "string" ? raw.adapter_id : "native",
    visibility: parseVisibility(raw.visibility), external_message_id: typeof raw.external_message_id === "string" ? raw.external_message_id : null,
  };
}

export async function listCommConversations(spaceId: string): Promise<{ conversations: CommConversationItem[] }> {
  const raw = await apiClient.get<Record<string, unknown>[] | { conversations: Record<string, unknown>[] }>(`/api/v1/conversations?space_id=${enc(spaceId)}`);
  const rows = Array.isArray(raw) ? raw : (raw.conversations ?? []);
  return { conversations: rows.map((row) => normalizeCommConversation(row, spaceId)) };
}

export async function patchConversationComm(id: string, body: UpdateConversationCommRequest): Promise<CommConversationItem> {
  const raw = await apiClient.patch<Record<string, unknown>>(`/api/v1/conversations/${enc(id)}`, body);
  return normalizeCommConversation(raw, String(raw.space_id ?? ""));
}

export async function createTopicConversation(spaceId: string, title: string, topicSlug?: string): Promise<CommConversationItem> {
  const created = await apiClient.post<Record<string, unknown>>("/api/v1/conversations", { space_id: spaceId, title });
  const id = String(created.id ?? "");
  const slug = topicSlug?.trim() || null;
  try { return await patchConversationComm(id, { space_kind: "topic", topic_slug: slug }); }
  catch { return { ...normalizeCommConversation(created, spaceId), space_kind: "topic", topic_slug: slug }; }
}

export async function listCommMessages(conversationId: string, opts?: { limit?: number; before?: string }): Promise<{ messages: CommChatMessage[] }> {
  const qs = new URLSearchParams();
  if (opts?.limit && Number.isFinite(opts.limit)) qs.set("limit", String(Math.max(1, Math.floor(opts.limit))));
  if (opts?.before) qs.set("before", opts.before);
  const raw = await apiClient.get<Record<string, unknown>[] | { messages: Record<string, unknown>[] }>(
    `/api/v1/conversations/${enc(conversationId)}/messages${qs.toString() ? `?${qs.toString()}` : ""}`,
  );
  const rows = Array.isArray(raw) ? raw : (raw.messages ?? []);
  return { messages: rows.map((row) => normalizeCommMessage(row, conversationId)) };
}

export function listCommIdentities(spaceId: string, opts?: { kind?: CommIdentityKind; q?: string }): Promise<CommIdentityView[]> {
  const qs = new URLSearchParams();
  if (opts?.kind) qs.set("kind", opts.kind);
  if (opts?.q?.trim()) qs.set("q", opts.q.trim());
  return apiClient.get<CommIdentityView[]>(`/api/v1/spaces/${enc(spaceId)}/comm/identities${qs.toString() ? `?${qs.toString()}` : ""}`);
}

export const createCommIdentity = (spaceId: string, body: CreateCommIdentityRequest) =>
  apiClient.post<CommIdentityView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities`, body);
export const updateCommIdentity = (spaceId: string, identityId: string, body: UpdateCommIdentityRequest) =>
  apiClient.patch<CommIdentityView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(identityId)}`, body);
export const mergeCommIdentities = (spaceId: string, targetId: string, sourceId: string) =>
  apiClient.post<CommIdentityView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(targetId)}/merge`, { source_identity_id: sourceId });
export const addChannelBinding = (spaceId: string, identityId: string, body: UpsertChannelBindingRequest) =>
  apiClient.post<CommChannelBindingView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(identityId)}/bindings`, body);
export const deleteChannelBinding = (spaceId: string, identityId: string, bindingId: string) =>
  apiClient.del<void>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(identityId)}/bindings/${enc(bindingId)}`);
export const listConversationParticipants = (conversationId: string) =>
  apiClient.get<ConversationParticipantView[]>(`/api/v1/conversations/${enc(conversationId)}/participants`);
export const addConversationParticipant = (conversationId: string, identityId: string, memberRole?: ParticipantRole) =>
  apiClient.post<ConversationParticipantView>(`/api/v1/conversations/${enc(conversationId)}/participants`, { identity_id: identityId, member_role: memberRole });
export const removeConversationParticipant = (conversationId: string, identityId: string) =>
  apiClient.del<void>(`/api/v1/conversations/${enc(conversationId)}/participants/${enc(identityId)}`);

export async function getMessageThread(conversationId: string, rootMessageId: string): Promise<ThreadViewResponse> {
  const raw = await apiClient.get<{ conversation_id: string; root_message: Record<string, unknown>; replies: Record<string, unknown>[]; reply_count: number; effective_ceiling?: string }>(
    `/api/v1/conversations/${enc(conversationId)}/threads/${enc(rootMessageId)}`,
  );
  return {
    conversation_id: raw.conversation_id || conversationId,
    root_message: normalizeCommMessage(raw.root_message, conversationId),
    replies: (raw.replies ?? []).map((r) => normalizeCommMessage(r, conversationId)),
    reply_count: raw.reply_count ?? (raw.replies?.length ?? 0),
    effective_ceiling: raw.effective_ceiling,
  };
}

export async function postThreadMessage(conversationId: string, rootMessageId: string, body: PostCommMessageRequest): Promise<CommMessageResponse> {
  const raw = await apiClient.post<{ message: Record<string, unknown>; effective_ceiling?: string; allow_always_stripped?: boolean }>(
    `/api/v1/conversations/${enc(conversationId)}/threads/${enc(rootMessageId)}`, body,
  );
  return { message: normalizeCommMessage(raw.message, conversationId), effective_ceiling: raw.effective_ceiling, allow_always_stripped: raw.allow_always_stripped };
}
