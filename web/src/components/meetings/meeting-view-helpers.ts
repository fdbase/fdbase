import type { TranslationKey } from "../../lib/locales/zh-CN.ts";
import type { MeetingChapter, MeetingItem } from "../../types.ts";

export const MEETING_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MEETING_PROCESSING_STATUSES: ReadonlySet<string> = new Set([
  "uploaded",
  "transcribing",
  "analyzing",
]);

export function isMeetingProcessing(status?: string | null): boolean {
  return Boolean(status && MEETING_PROCESSING_STATUSES.has(status));
}

export function getMeetingSourceTranslationKey(source: string): TranslationKey | null {
  switch (source) {
    case "upload":
      return "meetings.source.upload";
    case "im_import":
      return "meetings.source.im_import";
    case "audio_ingest":
      return "meetings.source.audio_ingest";
    case "desktop_dual_track":
      return "meetings.source.desktop_dual_track";
    default:
      return null;
  }
}

export function getMeetingStatusBadgeTone(
  status: string,
): "destructive" | "warning" | "info" | "neutral" {
  if (status === "failed") return "destructive";
  if (status === "audio_only") return "warning";
  if (status === "ready") return "neutral";
  return "info";
}

export function extractMeetingAudioPath(meeting: MeetingItem | null): string | null {
  if (!meeting?.summary_json) return null;
  const raw =
    meeting.summary_json.audio_rel_path ??
    meeting.summary_json.media_path ??
    meeting.summary_json.audio_path;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function extractRelPathFromRouteHint(routeHint?: string): string | null {
  if (!routeHint) return null;
  const qIdx = routeHint.indexOf("?");
  if (qIdx < 0) return null;
  const queryPart = routeHint.slice(qIdx + 1).split("#")[0];
  const fileParam = new URLSearchParams(queryPart).get("file");
  return fileParam && fileParam.trim() ? fileParam.trim() : null;
}

export function safeMeetingFileSlug(title: string): string {
  return title.replace(/[^\w\u4e00-\u9fa5-]+/g, "-") || "meeting";
}

export function stripFileExtension(filename: string): string {
  return filename.replace(/\.[^.]+$/, "");
}

export function mergeMeetingListsPreservingDetail(
  prev: ReadonlyArray<MeetingItem>,
  incoming: ReadonlyArray<MeetingItem>,
): MeetingItem[] {
  const prevById = new Map(prev.map((m) => [m.id, m]));
  return incoming.map((item) => {
    const existing = prevById.get(item.id);
    if (!existing) return item;
    return {
      ...item,
      attachments:
        item.attachments && item.attachments.length > 0
          ? item.attachments
          : (existing.attachments ?? []),
      segments:
        item.segments && item.segments.length > 0 ? item.segments : (existing.segments ?? []),
      chapters:
        item.chapters && item.chapters.length > 0 ? item.chapters : (existing.chapters ?? []),
      keywords:
        item.keywords && item.keywords.length > 0 ? item.keywords : (existing.keywords ?? []),
      transcript_md: item.transcript_md || existing.transcript_md,
    };
  });
}

export function resolveNextSelectedMeeting(params: {
  meetingList: ReadonlyArray<MeetingItem>;
  prevSelectedId: string | null;
  initialTargetId?: string;
  appliedInitialTarget?: string;
}): {
  selected: MeetingItem | null;
  matchedInitialTarget: boolean;
} {
  const { meetingList, prevSelectedId, initialTargetId, appliedInitialTarget } = params;
  if (
    initialTargetId &&
    appliedInitialTarget !== initialTargetId &&
    meetingList.some((m) => m.id === initialTargetId)
  ) {
    return {
      selected: meetingList.find((m) => m.id === initialTargetId) ?? null,
      matchedInitialTarget: true,
    };
  }
  if (prevSelectedId && meetingList.some((m) => m.id === prevSelectedId)) {
    return {
      selected: meetingList.find((m) => m.id === prevSelectedId) ?? null,
      matchedInitialTarget: false,
    };
  }
  return {
    selected: meetingList[0] ?? null,
    matchedInitialTarget: false,
  };
}

export function filterMeetingsByQuery(
  meetings: ReadonlyArray<MeetingItem>,
  query: string,
): MeetingItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...meetings];
  return meetings.filter(
    (m) =>
      m.title.toLowerCase().includes(q) ||
      (m.user_notes_md ?? "").toLowerCase().includes(q) ||
      (m.enhanced_md ?? "").toLowerCase().includes(q) ||
      (m.transcript_md ?? "").toLowerCase().includes(q),
  );
}

export function resolveMeetingAudioUrl(params: {
  meeting: MeetingItem | null;
  spaceSlug: string;
  resolvedAudioPaths: Readonly<Record<string, string>>;
  getMeetingAudioUrl: (meetingId: string) => string;
  getDownloadUrl: (spaceSlug: string, relPath: string) => string;
}): string | null {
  const { meeting, spaceSlug, resolvedAudioPaths, getMeetingAudioUrl, getDownloadUrl } = params;
  if (!meeting || meeting.raw_purged_at) return null;
  if (meeting.audio_url) return meeting.audio_url;
  const audioFileId = meeting.audio_file_id?.trim() || "";
  if (audioFileId) {
    return getMeetingAudioUrl(meeting.id);
  }
  const summaryPath = extractMeetingAudioPath(meeting);
  if (summaryPath) {
    return getDownloadUrl(spaceSlug, summaryPath);
  }
  const cacheKey = audioFileId ? `${spaceSlug}:${audioFileId}` : "";
  const resolvedRel = cacheKey ? resolvedAudioPaths[cacheKey] : undefined;
  return resolvedRel ? getDownloadUrl(spaceSlug, resolvedRel) : null;
}

export function buildMeetingEnhanceOptions(
  selectedTemplateValue: string,
  includeAttachments: boolean,
):
  | { rule_id: string; template_id: string; include_attachments: boolean }
  | { template_key: string; include_attachments: boolean } {
  if (selectedTemplateValue.startsWith("rule:")) {
    const id = selectedTemplateValue.slice(5);
    return {
      rule_id: id,
      template_id: id,
      include_attachments: includeAttachments,
    };
  }
  return {
    template_key: selectedTemplateValue.replace(/^preset:/, "") || "general",
    include_attachments: includeAttachments,
  };
}

export function resolveMeetingEnhanceTemplateValue(templateKey?: string | null): string {
  const clean = (templateKey || "").trim();
  return clean ? `preset:${clean}` : "preset:general";
}

export function buildMeetingChapterMarkers(
  chapters?: ReadonlyArray<MeetingChapter> | null,
): Array<{ id: string; title: string; seconds: number }> {
  return (chapters ?? []).map((ch) => ({
    id: ch.id,
    title: ch.title,
    seconds: Math.max(0, ch.start_ms / 1000),
  }));
}

export function toggleRecipeMeetingId(
  currentIds: ReadonlyArray<string>,
  meetingId: string,
  checked: boolean,
): string[] {
  if (checked) {
    return currentIds.includes(meetingId) ? [...currentIds] : [...currentIds, meetingId];
  }
  return currentIds.filter((id) => id !== meetingId);
}

export function getMeetingExportMime(format: "md" | "srt" | "vtt"): string {
  if (format === "md") return "text/markdown;charset=utf-8";
  if (format === "vtt") return "text/vtt;charset=utf-8";
  return "application/x-subrip;charset=utf-8";
}

export function buildMeetingResourceUri(spaceSlug: string, meetingId: string): string {
  return `fdb://${encodeURIComponent(spaceSlug)}/meetings/meeting/${encodeURIComponent(meetingId)}`;
}
