import type {
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  GenerateMeetingMinutesRequest,
  GenerateMeetingMinutesResponse,
  MeetingActionItemSummary,
  MeetingDetail,
  MeetingStatus,
  MeetingSummary,
  MeetingTranscriptSegmentDto,
  RenameMeetingSpeakerRequest,
  UpdateMeetingActionItemRequest,
  UpdateMeetingRequest,
  UpsertMeetingSegmentsRequest,
} from "./meetingsTypes";

export function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 0x3f];
    out += alphabet[(triple >> 12) & 0x3f];
    out += i + 1 < len ? alphabet[(triple >> 6) & 0x3f] : "=";
    out += i + 2 < len ? alphabet[triple & 0x3f] : "=";
  }
  return out;
}

export type ApiRequestFn = <T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: { signal?: AbortSignal; headers?: Record<string, string>; rawBody?: Uint8Array | string },
) => Promise<T>;

export function createMeetingsApi(request: ApiRequestFn, getApiOrigin: () => string) {
  return {
    listMeetings: async (
      params?: { space_id?: string; status?: MeetingStatus; q?: string; limit?: number },
      signal?: AbortSignal,
    ): Promise<MeetingSummary[]> => {
      const query = new URLSearchParams();
      if (params?.space_id) query.set("space_id", params.space_id);
      if (params?.status) query.set("status", params.status);
      if (params?.q) query.set("q", params.q);
      if (typeof params?.limit === "number") query.set("limit", String(params.limit));
      const qs = query.toString() ? `?${query.toString()}` : "";
      const raw = await request<
        MeetingSummary[] | { meetings?: MeetingSummary[]; items?: MeetingSummary[] }
      >("GET", `/api/v1/meetings${qs}`, undefined, { signal });
      if (Array.isArray(raw)) return raw;
      return raw.meetings ?? raw.items ?? [];
    },

    getMeeting: (meetingId: string, signal?: AbortSignal) =>
      request<MeetingDetail>("GET", `/api/v1/meetings/${encodeURIComponent(meetingId)}`, undefined, {
        signal,
      }),

    createMeeting: (body: CreateMeetingRequest) =>
      request<MeetingDetail>("POST", "/api/v1/meetings", body),

    updateMeeting: (meetingId: string, body: UpdateMeetingRequest) =>
      request<MeetingDetail>("PATCH", `/api/v1/meetings/${encodeURIComponent(meetingId)}`, body),

    deleteMeeting: (meetingId: string) =>
      request<void>("DELETE", `/api/v1/meetings/${encodeURIComponent(meetingId)}`),

    getMeetingAudioUrl: (meetingId: string) =>
      `${getApiOrigin()}/api/v1/meetings/${encodeURIComponent(meetingId)}/audio`,

    uploadMeetingAudio: async (
      meetingId: string,
      audioBytes: Uint8Array,
      filename: string,
      mimeType = "audio/flac",
    ): Promise<MeetingDetail> => {
      const boundary = `----fdbaseNshMeetingAudio${Date.now()}${Math.random().toString(16).slice(2)}`;
      const safeName = filename.replace(/[\r\n"\\]/g, "_") || "recording.flac";
      const safeMime = mimeType.replace(/[\r\n]/g, "") || "audio/flac";
      const encoder = new TextEncoder();
      const headerBytes = encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
      );
      const footerBytes = encoder.encode(`\r\n--${boundary}--\r\n`);
      const payload = new Uint8Array(headerBytes.length + audioBytes.length + footerBytes.length);
      payload.set(headerBytes, 0);
      payload.set(audioBytes, headerBytes.length);
      payload.set(footerBytes, headerBytes.length + audioBytes.length);
      return request<MeetingDetail>(
        "POST",
        `/api/v1/meetings/${encodeURIComponent(meetingId)}/audio`,
        undefined,
        {
          headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
          rawBody: payload,
        },
      );
    },

    listMeetingSegments: async (
      meetingId: string,
      signal?: AbortSignal,
    ): Promise<MeetingTranscriptSegmentDto[]> => {
      const raw = await request<
        MeetingTranscriptSegmentDto[] | { segments?: MeetingTranscriptSegmentDto[] }
      >("GET", `/api/v1/meetings/${encodeURIComponent(meetingId)}/segments`, undefined, { signal });
      if (Array.isArray(raw)) return raw;
      return raw.segments ?? [];
    },

    upsertMeetingSegments: async (
      meetingId: string,
      body: UpsertMeetingSegmentsRequest,
    ): Promise<MeetingTranscriptSegmentDto[]> => {
      const raw = await request<
        MeetingTranscriptSegmentDto[] | { segments?: MeetingTranscriptSegmentDto[] }
      >("PUT", `/api/v1/meetings/${encodeURIComponent(meetingId)}/segments`, body);
      if (Array.isArray(raw)) return raw;
      return raw.segments ?? [];
    },

    renameMeetingSpeaker: (meetingId: string, body: RenameMeetingSpeakerRequest) =>
      request<MeetingDetail | { updated_count?: number; segments?: MeetingTranscriptSegmentDto[] }>(
        "PATCH",
        `/api/v1/meetings/${encodeURIComponent(meetingId)}/speakers`,
        body,
      ),

    generateMeetingMinutes: (meetingId: string, body?: GenerateMeetingMinutesRequest) =>
      request<GenerateMeetingMinutesResponse>(
        "POST",
        `/api/v1/meetings/${encodeURIComponent(meetingId)}/generate-minutes`,
        body ?? {},
      ),

    createMeetingActionItem: (meetingId: string, body: CreateMeetingActionItemRequest) =>
      request<MeetingActionItemSummary>(
        "POST",
        `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items`,
        body,
      ),

    updateMeetingActionItem: (
      meetingId: string,
      itemId: string,
      body: UpdateMeetingActionItemRequest,
    ) =>
      request<MeetingActionItemSummary>(
        "PATCH",
        `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
        body,
      ),

    deleteMeetingActionItem: (meetingId: string, itemId: string) =>
      request<void>(
        "DELETE",
        `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      ),
  };
}
