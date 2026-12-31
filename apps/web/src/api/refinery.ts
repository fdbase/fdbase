import { apiFetch } from './client';
import type {
  RefineryDocumentDetail,
  RefineryDocumentId,
  RefineryDocumentSummary,
  RefineryJobStatus,
  RefinerySearchHit,
  SpaceId,
  SubmitRefineryTextRequest,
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

export function listRefineryDocuments(
  params: {
    spaceId: SpaceId;
    sourceUri?: string;
    status?: RefineryJobStatus;
  },
  signal?: AbortSignal,
): Promise<RefineryDocumentSummary[]> {
  const qs = buildQuery([
    ['space_id', params.spaceId],
    ['source_uri', params.sourceUri],
    ['status', params.status],
  ]);
  return apiFetch<RefineryDocumentSummary[]>(`/api/v1/refinery/documents${qs}`, {
    method: 'GET',
    signal,
  });
}

export function submitRefineryText(
  req: SubmitRefineryTextRequest,
  opts?: { sync?: boolean; signal?: AbortSignal },
): Promise<RefineryDocumentDetail> {
  const suffix = opts?.sync ? '?sync=true' : '';
  return apiFetch<RefineryDocumentDetail>(
    `/api/v1/refinery/documents/text${suffix}`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal: opts?.signal,
    },
  );
}

export function uploadRefineryFile(params: {
  spaceId: SpaceId;
  sourceUri: string;
  title: string;
  file: File;
  sync?: boolean;
  signal?: AbortSignal;
}): Promise<RefineryDocumentDetail> {
  const form = new FormData();
  form.append('space_id', params.spaceId);
  form.append('source_uri', params.sourceUri);
  form.append('title', params.title);
  form.append('file', params.file);

  const suffix = params.sync ? '?sync=true' : '';
  return apiFetch<RefineryDocumentDetail>(
    `/api/v1/refinery/documents/upload${suffix}`,
    {
      method: 'POST',
      body: form,
      signal: params.signal,
    },
  );
}

export function getRefineryDocument(
  id: RefineryDocumentId,
  signal?: AbortSignal,
): Promise<RefineryDocumentDetail> {
  return apiFetch<RefineryDocumentDetail>(
    `/api/v1/refinery/documents/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function reprocessRefineryDocument(
  id: RefineryDocumentId,
  signal?: AbortSignal,
): Promise<RefineryDocumentSummary> {
  return apiFetch<RefineryDocumentSummary>(
    `/api/v1/refinery/documents/${encodeURIComponent(id)}/reprocess`,
    {
      method: 'POST',
      signal,
    },
  );
}

export function deleteRefineryDocument(
  id: RefineryDocumentId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/refinery/documents/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export function searchRefineryChunks(
  params: {
    spaceId?: SpaceId;
    q: string;
    limit?: number;
  },
  signal?: AbortSignal,
): Promise<RefinerySearchHit[]> {
  const qs = buildQuery([
    ['space_id', params.spaceId],
    ['q', params.q],
    ['limit', params.limit !== undefined ? String(params.limit) : undefined],
  ]);
  return apiFetch<RefinerySearchHit[]>(`/api/v1/refinery/search${qs}`, {
    method: 'GET',
    signal,
  });
}
