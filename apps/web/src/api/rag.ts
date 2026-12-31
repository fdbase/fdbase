import { apiFetch } from './client';
import type {
  IndexRagDocumentRequest,
  RagDocumentId,
  RagDocumentSummary,
  RagSearchRequest,
  RagSearchResponse,
  RagStatusResponse,
  SpaceId,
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

export function getRagStatus(
  spaceId?: SpaceId,
  signal?: AbortSignal,
): Promise<RagStatusResponse> {
  const qs = buildQuery([['space_id', spaceId]]);
  return apiFetch<RagStatusResponse>(`/api/v1/rag/status${qs}`, {
    method: 'GET',
    signal,
  });
}

export function listRagDocuments(
  params: {
    spaceId: SpaceId;
    sourceUri?: string;
  },
  signal?: AbortSignal,
): Promise<RagDocumentSummary[]> {
  const qs = buildQuery([
    ['space_id', params.spaceId],
    ['source_uri', params.sourceUri],
  ]);
  return apiFetch<RagDocumentSummary[]>(`/api/v1/rag/documents${qs}`, {
    method: 'GET',
    signal,
  });
}

export function indexRagDocument(
  req: IndexRagDocumentRequest,
  opts?: { sync?: boolean; signal?: AbortSignal },
): Promise<RagDocumentSummary> {
  const suffix = opts?.sync ? '?sync=true' : '';
  return apiFetch<RagDocumentSummary>(`/api/v1/rag/index${suffix}`, {
    method: 'POST',
    body: JSON.stringify(req),
    signal: opts?.signal,
  });
}

export function deleteRagDocument(
  id: RagDocumentId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/rag/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function deleteRagSource(
  params: {
    spaceId: SpaceId;
    sourceUri: string;
  },
  signal?: AbortSignal,
): Promise<void> {
  const qs = buildQuery([
    ['space_id', params.spaceId],
    ['source_uri', params.sourceUri],
  ]);
  return apiFetch<void>(`/api/v1/rag/sources${qs}`, {
    method: 'DELETE',
    signal,
  });
}

export function searchRag(
  req: RagSearchRequest,
  signal?: AbortSignal,
): Promise<RagSearchResponse> {
  return apiFetch<RagSearchResponse>('/api/v1/rag/search', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}
