import { apiFetch } from './client';
import type {
  CollabCommentView,
  CollabPresenceHeartbeatRequest,
  CollabPresenceMember,
  CollabThreadId,
  CollabThreadStatus,
  CollabThreadSummary,
  CreateCollabCommentRequest,
  CreateCollabThreadRequest,
  SpaceId,
  UpdateCollabThreadStatusRequest,
} from './types';

function buildQuery(entries: Array<[string, string | undefined]>): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined && value.trim().length > 0) {
      params.set(key, value);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function listCollabThreads(
  params: {
    spaceId: SpaceId;
    targetUri?: string;
    status?: CollabThreadStatus;
  },
  signal?: AbortSignal,
): Promise<CollabThreadSummary[]> {
  const qs = buildQuery([
    ['space_id', params.spaceId],
    ['target_uri', params.targetUri],
    ['status', params.status],
  ]);
  return apiFetch<CollabThreadSummary[]>(`/api/v1/collab/threads${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createCollabThread(
  req: CreateCollabThreadRequest,
  signal?: AbortSignal,
): Promise<CollabThreadSummary> {
  return apiFetch<CollabThreadSummary>('/api/v1/collab/threads', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function createCollabComment(
  threadId: CollabThreadId,
  req: CreateCollabCommentRequest,
  signal?: AbortSignal,
): Promise<CollabCommentView> {
  return apiFetch<CollabCommentView>(
    `/api/v1/collab/threads/${encodeURIComponent(threadId)}/comments`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function updateCollabThreadStatus(
  threadId: CollabThreadId,
  req: UpdateCollabThreadStatusRequest,
  signal?: AbortSignal,
): Promise<CollabThreadSummary> {
  return apiFetch<CollabThreadSummary>(
    `/api/v1/collab/threads/${encodeURIComponent(threadId)}/status`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteCollabThread(
  threadId: CollabThreadId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/collab/threads/${encodeURIComponent(threadId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export function heartbeatCollabPresence(
  req: CollabPresenceHeartbeatRequest,
  signal?: AbortSignal,
): Promise<CollabPresenceMember[]> {
  return apiFetch<CollabPresenceMember[]>('/api/v1/collab/presence', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function listCollabPresence(
  params: {
    spaceId: SpaceId;
    targetUri?: string;
  },
  signal?: AbortSignal,
): Promise<CollabPresenceMember[]> {
  const qs = buildQuery([
    ['space_id', params.spaceId],
    ['target_uri', params.targetUri],
  ]);
  return apiFetch<CollabPresenceMember[]>(`/api/v1/collab/presence${qs}`, {
    method: 'GET',
    signal,
  });
}
