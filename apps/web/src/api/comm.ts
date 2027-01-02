import { apiFetch } from './client';
import type {
  AddParticipantRequest, CommChannelBindingView, CommIdentityKind, CommIdentityView,
  CommMessageResponse, CommProtocol, CommSpaceKind, ConversationId,
  ConversationParticipantView, CreateCommIdentityRequest, MarkConversationReadRequest,
  MessageId, MessageVisibility, ParticipantRole, PostCommMessageRequest, SpaceId,
  ThreadViewResponse, UpdateCommIdentityRequest, UpsertChannelBindingRequest,
} from '@fdbase/api-client';

export type {
  AddParticipantRequest, CommChannelBindingView, CommIdentityKind, CommIdentityView,
  CommMessageResponse, CommProtocol, CommSpaceKind, ConversationParticipantView,
  CreateCommIdentityRequest, MarkConversationReadRequest, MessageVisibility,
  ParticipantRole, PostCommMessageRequest, ThreadViewResponse,
  UpdateCommIdentityRequest, UpsertChannelBindingRequest,
};

const enc = encodeURIComponent;

function commQs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

function sendJson<T>(path: string, method: 'POST' | 'PATCH', body: unknown, signal?: AbortSignal): Promise<T> {
  return apiFetch<T>(path, { method, body: JSON.stringify(body), signal });
}

export const listCommIdentities = (
  spaceId: SpaceId, params?: { kind?: CommIdentityKind | null; q?: string | null }, signal?: AbortSignal,
) => apiFetch<CommIdentityView[]>(`/api/v1/spaces/${enc(spaceId)}/comm/identities${commQs({ kind: params?.kind, q: params?.q })}`, { method: 'GET', signal });

export const createCommIdentity = (spaceId: SpaceId, body: CreateCommIdentityRequest, signal?: AbortSignal) =>
  sendJson<CommIdentityView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities`, 'POST', body, signal);

export const updateCommIdentity = (spaceId: SpaceId, identityId: string, body: UpdateCommIdentityRequest, signal?: AbortSignal) =>
  sendJson<CommIdentityView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(identityId)}`, 'PATCH', body, signal);

export const mergeCommIdentities = (spaceId: SpaceId, targetId: string, sourceId: string, signal?: AbortSignal) =>
  sendJson<CommIdentityView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(targetId)}/merge`, 'POST', { source_identity_id: sourceId }, signal);

export const addChannelBinding = (spaceId: SpaceId, identityId: string, body: UpsertChannelBindingRequest, signal?: AbortSignal) =>
  sendJson<CommChannelBindingView>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(identityId)}/bindings`, 'POST', body, signal);

export const deleteChannelBinding = (spaceId: SpaceId, identityId: string, bindingId: string, signal?: AbortSignal) =>
  apiFetch<void>(`/api/v1/spaces/${enc(spaceId)}/comm/identities/${enc(identityId)}/bindings/${enc(bindingId)}`, { method: 'DELETE', signal });

export const listConversationParticipants = (convId: ConversationId, signal?: AbortSignal) =>
  apiFetch<ConversationParticipantView[]>(`/api/v1/conversations/${enc(convId)}/participants`, { method: 'GET', signal });

export const addConversationParticipant = (convId: ConversationId, body: AddParticipantRequest, signal?: AbortSignal) =>
  sendJson<ConversationParticipantView>(`/api/v1/conversations/${enc(convId)}/participants`, 'POST', body, signal);

export const removeConversationParticipant = (convId: ConversationId, identityId: string, signal?: AbortSignal) =>
  apiFetch<void>(`/api/v1/conversations/${enc(convId)}/participants/${enc(identityId)}`, { method: 'DELETE', signal });

export const markConversationRead = (convId: ConversationId, body: MarkConversationReadRequest = {}, signal?: AbortSignal) =>
  sendJson<ConversationParticipantView>(`/api/v1/conversations/${enc(convId)}/participants/read`, 'POST', body, signal);

export const postCommMessage = (convId: ConversationId, body: PostCommMessageRequest, signal?: AbortSignal) =>
  sendJson<CommMessageResponse>(`/api/v1/conversations/${enc(convId)}/messages`, 'POST', body, signal);

export const getConversationThread = (
  convId: ConversationId, rootId: MessageId, params?: { limit?: number; viewer_identity_id?: string }, signal?: AbortSignal,
) => apiFetch<ThreadViewResponse>(`/api/v1/conversations/${enc(convId)}/threads/${enc(rootId)}${commQs({ limit: params?.limit, viewer_identity_id: params?.viewer_identity_id })}`, { method: 'GET', signal });

export const postConversationThreadMessage = (convId: ConversationId, rootId: MessageId, body: PostCommMessageRequest, signal?: AbortSignal) =>
  sendJson<CommMessageResponse>(`/api/v1/conversations/${enc(convId)}/threads/${enc(rootId)}`, 'POST', body, signal);
