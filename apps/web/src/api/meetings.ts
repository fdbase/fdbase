import { ApiRequestError, apiFetch, getStoredToken } from './client';
import type {
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  MeetingActionItemId,
  MeetingActionItemSummary,
  MeetingDetail,
  MeetingId,
  MeetingStatus,
  MeetingSummary,
  SpaceId,
  UpdateMeetingActionItemRequest,
  UpdateMeetingRequest,
} from './types';

function buildQuery(
  params: Record<string, string | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, value);
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export interface ListMeetingsParams {
  spaceId?: SpaceId;
  status?: MeetingStatus;
  q?: string;
}

export function listMeetings(
  params?: ListMeetingsParams,
  signal?: AbortSignal,
): Promise<MeetingSummary[]> {
  const qs = buildQuery({
    space_id: params?.spaceId,
    status: params?.status,
    q: params?.q,
  });
  return apiFetch<MeetingSummary[]>(`/api/v1/meetings${qs}`, {
    method: 'GET',
    signal,
  });
}

export function getMeeting(
  id: MeetingId,
  signal?: AbortSignal,
): Promise<MeetingDetail> {
  return apiFetch<MeetingDetail>(`/api/v1/meetings/${encodeURIComponent(id)}`, {
    method: 'GET',
    signal,
  });
}

export function createMeeting(
  req: CreateMeetingRequest,
  signal?: AbortSignal,
): Promise<MeetingDetail> {
  return apiFetch<MeetingDetail>('/api/v1/meetings', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateMeeting(
  id: MeetingId,
  req: UpdateMeetingRequest,
  signal?: AbortSignal,
): Promise<MeetingDetail> {
  return apiFetch<MeetingDetail>(`/api/v1/meetings/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteMeeting(
  id: MeetingId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/meetings/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function uploadMeetingAudio(
  meetingId: MeetingId,
  file: File,
  signal?: AbortSignal,
): Promise<MeetingSummary> {
  const formData = new FormData();
  formData.append('file', file);
  return apiFetch<MeetingSummary>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/audio`,
    {
      method: 'POST',
      body: formData,
      signal,
    },
  );
}

export function getMeetingAudioUrl(meetingId: MeetingId): string {
  return `/api/v1/meetings/${encodeURIComponent(meetingId)}/audio`;
}

export async function downloadMeetingAudio(
  meetingId: MeetingId,
  filename: string,
  signal?: AbortSignal,
): Promise<void> {
  const headers = new Headers();
  const token = getStoredToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await fetch(getMeetingAudioUrl(meetingId), {
    method: 'GET',
    headers,
    signal,
  });
  if (!res.ok) {
    let code = `http_${res.status}`;
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      const parsed = (await res.json()) as {
        code?: unknown;
        message?: unknown;
      };
      if (typeof parsed.code === 'string') code = parsed.code;
      if (typeof parsed.message === 'string') message = parsed.message;
    } catch {
      // Keep HTTP fallback message.
    }
    throw new ApiRequestError(res.status, code, message);
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename || 'meeting-audio';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

export function createMeetingActionItem(
  meetingId: MeetingId,
  req: CreateMeetingActionItemRequest,
  signal?: AbortSignal,
): Promise<MeetingActionItemSummary> {
  return apiFetch<MeetingActionItemSummary>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function updateMeetingActionItem(
  meetingId: MeetingId,
  itemId: MeetingActionItemId,
  req: UpdateMeetingActionItemRequest,
  signal?: AbortSignal,
): Promise<MeetingActionItemSummary> {
  return apiFetch<MeetingActionItemSummary>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteMeetingActionItem(
  meetingId: MeetingId,
  itemId: MeetingActionItemId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}
