import { apiFetch, apiFetchRaw } from './client';
import type {
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  ExtractMeetingActionsRequest,
  ExtractMeetingActionsResponse,
  GenerateMeetingMinutesRequest,
  GenerateMeetingMinutesResponse,
  MeetingActionItemId,
  MeetingActionItemSummary,
  MeetingDetail,
  MeetingId,
  MeetingStatus,
  MeetingSummary,
  MeetingTranscriptSegment,
  RenameMeetingSpeakerRequest,
  SpaceId,
  UpdateMeetingActionItemRequest,
  UpdateMeetingRequest,
  UpsertMeetingSegmentsRequest,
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
): Promise<MeetingDetail> {
  const formData = new FormData();
  formData.append('file', file);
  return apiFetch<MeetingDetail>(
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

export async function fetchMeetingAudioBlob(
  meetingId: MeetingId,
  signal?: AbortSignal,
): Promise<Blob> {
  const res = await apiFetchRaw(getMeetingAudioUrl(meetingId), {
    method: 'GET',
    signal,
  });
  return res.blob();
}

export async function downloadMeetingAudio(
  meetingId: MeetingId,
  filename: string,
  signal?: AbortSignal,
): Promise<void> {
  const blob = await fetchMeetingAudioBlob(meetingId, signal);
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

export function listMeetingSegments(
  meetingId: MeetingId,
  signal?: AbortSignal,
): Promise<MeetingTranscriptSegment[]> {
  return apiFetch<MeetingTranscriptSegment[]>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/segments`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function upsertMeetingSegments(
  meetingId: MeetingId,
  req: UpsertMeetingSegmentsRequest,
  signal?: AbortSignal,
): Promise<MeetingDetail> {
  return apiFetch<MeetingDetail>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/segments`,
    {
      method: 'PUT',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function renameMeetingSpeaker(
  meetingId: MeetingId,
  req: RenameMeetingSpeakerRequest,
  signal?: AbortSignal,
): Promise<MeetingDetail> {
  return apiFetch<MeetingDetail>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/speakers`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function generateMeetingMinutes(
  meetingId: MeetingId,
  req: GenerateMeetingMinutesRequest = {},
  signal?: AbortSignal,
): Promise<GenerateMeetingMinutesResponse> {
  return apiFetch<GenerateMeetingMinutesResponse>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/generate-minutes`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function extractMeetingActions(
  meetingId: MeetingId,
  req: ExtractMeetingActionsRequest = {},
  signal?: AbortSignal,
): Promise<ExtractMeetingActionsResponse> {
  return apiFetch<ExtractMeetingActionsResponse>(
    `/api/v1/meetings/${encodeURIComponent(meetingId)}/extract-actions`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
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
