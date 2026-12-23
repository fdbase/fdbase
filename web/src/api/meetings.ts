import {
  ApiError,
  extractErrorMessage,
  requestJSON,
  signalInit,
  unwrapItems,
  type ApiRequestOptions,
} from "../lib/http.ts";
import type {
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  CreateMeetingRuleRequest,
  EnhanceMeetingOptions,
  MeetingASRStatus,
  MeetingAttachment,
  MeetingItem,
  MeetingRule,
  MeetingSpeakerStat,
  PushMeetingActionItemRequest,
  PushMeetingActionItemResponse,
  RenameMeetingSpeakerRequest,
  RetryMeetingTranscribeRequest,
  TranscribeMeetingAudioRequest,
  UpdateMeetingRequest,
  UpdateMeetingSegmentRequest,
} from "../types.ts";

export const meetingsApi = {
  getMeetingAudioUrl(id: string): string {
    return `/api/v1/meetings/${encodeURIComponent(id)}/audio`;
  },

  getMeetingExportUrl(id: string, format: "md" | "srt" | "vtt"): string {
    return `/api/v1/meetings/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`;
  },

  async getMeetingASRStatus(options?: ApiRequestOptions): Promise<MeetingASRStatus> {
    return requestJSON<MeetingASRStatus>("/api/v1/meetings/asr/status", signalInit(options));
  },

  async listMeetings(
    slug: string,
    options?: ApiRequestOptions & { q?: string; status?: string; speaker?: string },
  ): Promise<MeetingItem[]> {
    const params = new URLSearchParams();
    if (options?.q?.trim()) params.set("q", options.q.trim());
    if (options?.status?.trim()) params.set("status", options.status.trim());
    if (options?.speaker?.trim()) params.set("speaker", options.speaker.trim());
    const qs = params.toString();
    const data = await requestJSON<{ items?: MeetingItem[] } | MeetingItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meetings${qs ? `?${qs}` : ""}`,
      signalInit(options),
    );
    return unwrapItems(data).map((m) => ({
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    }));
  },

  async createMeeting(slug: string, input: CreateMeetingRequest): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meetings`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async transcribeMeetingAudio(
    slug: string,
    input: TranscribeMeetingAudioRequest,
  ): Promise<MeetingItem> {
    const url = `/api/v1/spaces/${encodeURIComponent(slug)}/meetings/transcribe`;
    let data: { meeting?: MeetingItem } & Partial<MeetingItem>;

    if (input.file) {
      const form = new FormData();
      const fileName =
        input.filename ||
        (typeof File !== "undefined" && input.file instanceof File
          ? input.file.name
          : "recording.webm");
      form.append("file", input.file, fileName);
      form.append("title", input.title);
      form.append("consent_ack", input.consent_ack ? "true" : "false");
      if (input.language) form.append("language", input.language);
      if (input.prompt) form.append("prompt", input.prompt);
      if (input.hotwords?.length) form.append("hotwords", input.hotwords.join(","));
      if (input.user_notes_md) form.append("user_notes_md", input.user_notes_md);
      if (input.source) form.append("source", input.source);
      if (input.retention_policy) form.append("retention_policy", input.retention_policy);
      if (input.template_key) form.append("template_key", input.template_key);
      if (input.auto_enhance !== undefined) {
        form.append("auto_enhance", input.auto_enhance ? "true" : "false");
      }
      if (input.async !== undefined) form.append("async", input.async ? "true" : "false");

      const res = await fetch(url, {
        method: "POST",
        credentials: "include",
        body: form,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const { message, detail } = extractErrorMessage(res.status, text);
        throw new ApiError(res.status, message, detail);
      }
      const text = await res.text();
      data = text.trim()
        ? (JSON.parse(text) as { meeting?: MeetingItem } & Partial<MeetingItem>)
        : {};
    } else {
      data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(url, {
        method: "POST",
        body: JSON.stringify({
          title: input.title,
          filename: input.filename,
          audio_base64: input.audio_base64,
          mime_type: input.mime_type,
          language: input.language,
          prompt: input.prompt,
          hotwords: input.hotwords,
          user_notes_md: input.user_notes_md,
          source: input.source,
          consent_ack: input.consent_ack,
          retention_policy: input.retention_policy ?? "keep",
          template_key: input.template_key,
          auto_enhance: input.auto_enhance,
          async: input.async,
        }),
      });
    }

    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async getMeeting(id: string, options?: ApiRequestOptions): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}`,
      signalInit(options),
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeeting(id: string, patch: UpdateMeetingRequest): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async deleteMeeting(id: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(`/api/v1/meetings/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async uploadMeetingAudio(id: string, formData: FormData): Promise<MeetingItem> {
    const res = await fetch(`/api/v1/meetings/${encodeURIComponent(id)}/audio`, {
      method: "POST",
      credentials: "include",
      body: formData,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const text = await res.text();
    const data = text.trim()
      ? (JSON.parse(text) as { meeting?: MeetingItem } & Partial<MeetingItem>)
      : {};
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async retryMeetingTranscribe(
    id: string,
    opts?: RetryMeetingTranscribeRequest,
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/transcribe`,
      {
        method: "POST",
        body: JSON.stringify(opts ?? {}),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeetingNotes(id: string, userNotesMd: string): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/notes`,
      {
        method: "PATCH",
        body: JSON.stringify({ user_notes_md: userNotesMd }),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async enhanceMeeting(
    id: string,
    templateIdOrOpts?: string | EnhanceMeetingOptions,
  ): Promise<MeetingItem> {
    const payload =
      typeof templateIdOrOpts === "string"
        ? templateIdOrOpts
          ? { template_id: templateIdOrOpts }
          : {}
        : (templateIdOrOpts ?? {});
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/enhance`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async getMeetingSpeakers(id: string, options?: ApiRequestOptions): Promise<MeetingSpeakerStat[]> {
    const data = await requestJSON<{ items?: MeetingSpeakerStat[] } | MeetingSpeakerStat[]>(
      `/api/v1/meetings/${encodeURIComponent(id)}/speakers`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async renameMeetingSpeaker(id: string, input: RenameMeetingSpeakerRequest): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/speakers/rename`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeetingSegment(
    id: string,
    segId: string,
    input: UpdateMeetingSegmentRequest,
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async listMeetingAttachments(
    id: string,
    options?: ApiRequestOptions,
  ): Promise<MeetingAttachment[]> {
    const data = await requestJSON<{ items?: MeetingAttachment[] } | MeetingAttachment[]>(
      `/api/v1/meetings/${encodeURIComponent(id)}/attachments`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async uploadMeetingAttachment(
    id: string,
    formData: FormData,
  ): Promise<{ attachment: MeetingAttachment; meeting?: MeetingItem }> {
    const res = await fetch(`/api/v1/meetings/${encodeURIComponent(id)}/attachments`, {
      method: "POST",
      credentials: "include",
      body: formData,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const text = await res.text();
    return JSON.parse(text) as { attachment: MeetingAttachment; meeting?: MeetingItem };
  },

  async deleteMeetingAttachment(id: string, attId: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(
      `/api/v1/meetings/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attId)}`,
      { method: "DELETE" },
    );
  },

  async createMeetingActionItem(
    id: string,
    item: CreateMeetingActionItemRequest,
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/action-items`,
      {
        method: "POST",
        body: JSON.stringify(item),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeetingActionItem(
    meetingId: string,
    itemId: string,
    input: {
      status?: string;
      title?: string;
      owner?: string;
      due_date?: string;
      priority?: string;
    },
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async deleteMeetingActionItem(id: string, itemId: string): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/action-items/${encodeURIComponent(itemId)}`,
      { method: "DELETE" },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async pushMeetingActionItem(
    id: string,
    itemId: string,
    input: PushMeetingActionItemRequest,
  ): Promise<PushMeetingActionItemResponse> {
    return requestJSON<PushMeetingActionItemResponse>(
      `/api/v1/meetings/${encodeURIComponent(id)}/action-items/${encodeURIComponent(itemId)}/push`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  async listMeetingRules(slug: string, options?: ApiRequestOptions): Promise<MeetingRule[]> {
    const data = await requestJSON<{ items?: MeetingRule[] } | MeetingRule[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meeting-rules`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async createMeetingRule(slug: string, input: CreateMeetingRuleRequest): Promise<MeetingRule> {
    const data = await requestJSON<{ rule?: MeetingRule } & Partial<MeetingRule>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meeting-rules`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.rule ?? data) as MeetingRule;
  },
};
