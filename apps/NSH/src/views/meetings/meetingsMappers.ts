import type {
  GenerateMeetingMinutesResponse,
  MeetingConsentMode,
  MeetingDetail,
  MeetingMinutesTemplate,
  MeetingSegmentChannel,
  MeetingTranscriptSegmentDto,
  UpsertTranscriptSegmentItem,
} from "../../lib/types";
import type {
  ConsentMode,
  MeetingActionItem,
  MinutesGenerationMode,
  StructuredMeetingMinutesPayload,
  TranscriptSegment,
} from "./meetingsBridge";

export function mapConsentToServer(mode: ConsentMode): MeetingConsentMode {
  if (mode === "announced") return "announced_notice";
  if (mode === "local_private") return "local_private";
  return "explicit_banner";
}

export function mapConsentFromServer(raw?: string | null): ConsentMode {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "announced_notice" || normalized === "announced") return "announced";
  if (normalized === "local_private") return "local_private";
  return "explicit_banner";
}

export function normalizeSegmentChannel(channel?: string | null): MeetingSegmentChannel {
  switch ((channel ?? "").trim().toLowerCase()) {
    case "mic":
      return "mic";
    case "system":
      return "system";
    case "dual_lr":
      return "dual_lr";
    default:
      return "mixed";
  }
}

export function mapServerSegmentToLocal(seg: MeetingTranscriptSegmentDto): TranscriptSegment {
  return {
    segmentId: seg.id || `seg-${seg.seq}`,
    index: seg.seq,
    startMs: Number(seg.start_ms ?? 0),
    endMs: Number(seg.end_ms ?? 0),
    channel: normalizeSegmentChannel(seg.channel),
    speakerLabel: seg.speaker_label?.trim() ? seg.speaker_label : null,
    text: seg.text ?? "",
    confidence: typeof seg.confidence === "number" ? seg.confidence : null,
  };
}

export function mapLocalSegmentsToUpsert(
  segments: TranscriptSegment[],
): UpsertTranscriptSegmentItem[] {
  return segments
    .filter((s) => s.text.trim().length > 0)
    .map((s, idx) => ({
      seq: idx,
      start_ms: Math.max(0, Math.round(s.startMs)),
      end_ms: Math.max(Math.max(0, Math.round(s.startMs)), Math.round(s.endMs)),
      channel: normalizeSegmentChannel(s.channel),
      speaker_label: s.speakerLabel?.trim() ?? "",
      text: s.text.trim(),
      confidence: typeof s.confidence === "number" ? s.confidence : null,
    }));
}

function buildMinutesMarkdown(
  title: string,
  summary: string,
  decisions: string[],
  actionItems: MeetingActionItem[],
): string {
  let pageMd = `# ${title} — 会议纪要\n\n## 摘要\n\n${summary}\n\n`;
  if (decisions.length > 0) {
    pageMd += "## 关键结论\n\n";
    for (const d of decisions) pageMd += `- ${d}\n`;
    pageMd += "\n";
  }
  if (actionItems.length > 0) {
    pageMd += "## 待办事项\n\n";
    for (const item of actionItems) {
      pageMd += `- [ ] ${item.title}（负责人：${item.owner || "待认领"}）\n`;
    }
    pageMd += "\n";
  }
  return pageMd;
}

export function buildMinutesFromServerResponse(
  resp: GenerateMeetingMinutesResponse,
  spaceSlug: string,
  consentMode: ConsentMode,
  template: MeetingMinutesTemplate,
): StructuredMeetingMinutesPayload {
  const detail = resp.detail;
  const meeting = detail.meeting;
  const meetingId = meeting.id;
  const title = meeting.title || "Meeting Recording";
  const summary =
    meeting.summary_md?.trim() || detail.notes_md?.trim() || `会议「${title}」纪要已生成。`;
  const decisions = Array.isArray(resp.decisions)
    ? resp.decisions.filter((d) => d.trim().length > 0)
    : [];
  const rawItems =
    detail.action_items && detail.action_items.length > 0
      ? detail.action_items
      : resp.created_action_items ?? [];
  const actionItems: MeetingActionItem[] = rawItems.map((it) => ({
    title: it.title,
    owner: it.assignee_name ?? null,
    dueDate: it.due_at ?? null,
    priority: it.priority || "medium",
    status: it.status || "open",
    sourceSegmentId: it.id,
  }));
  const generatedAt = meeting.updated_at || new Date().toISOString();
  const markdown =
    detail.notes_md?.trim() || buildMinutesMarkdown(title, summary, decisions, actionItems);
  const generationMode: MinutesGenerationMode =
    resp.generation_mode === "llm" ? "llm" : "heuristic_fallback";

  return {
    sessionId: meetingId,
    meetingId,
    title,
    spaceSlug,
    consentMode,
    enableCrossMeetingVoiceprint: false,
    generatedAt,
    generationMode,
    template,
    syncedMemoryCount: resp.synced_memory_count ?? 0,
    summary,
    decisions,
    actionItems,
    pagePayload: {
      spaceSlug,
      title: `${title} — 会议纪要`,
      markdown,
      metadata: {
        source: "server_meetings_v2",
        meetingId,
        template,
        generationMode,
        consentMode,
        enableCrossMeetingVoiceprint: false,
        generatedAt,
      },
    },
    tableRows: actionItems.map((item) => ({
      title: item.title,
      owner: item.owner ?? "待认领",
      dueDate: item.dueDate ?? "",
      priority: item.priority,
      status: item.status,
      meetingTitle: title,
      sessionId: meetingId,
      sourceSegmentId: item.sourceSegmentId ?? "",
    })),
    memoryProposals: decisions.map((content) => ({
      spaceSlug,
      kind: "decision",
      content,
      sourceSessionId: meetingId,
      enableCrossMeetingVoiceprint: false,
    })),
  };
}

export function buildMinutesFromLoadedDetail(
  detail: MeetingDetail,
  spaceSlug: string,
  consentMode: ConsentMode,
): StructuredMeetingMinutesPayload | null {
  const summary = detail.meeting.summary_md?.trim() ?? "";
  const notes = detail.notes_md?.trim() ?? "";
  const items = detail.action_items ?? [];
  if (!summary && !notes && items.length === 0) return null;

  const title = detail.meeting.title || "Meeting Recording";
  const meetingId = detail.meeting.id;
  const actionItems: MeetingActionItem[] = items.map((it) => ({
    title: it.title,
    owner: it.assignee_name ?? null,
    dueDate: it.due_at ?? null,
    priority: it.priority || "medium",
    status: it.status || "open",
    sourceSegmentId: it.id,
  }));
  const effectiveSummary = summary || notes;
  const markdown = notes || buildMinutesMarkdown(title, effectiveSummary, [], actionItems);

  return {
    sessionId: meetingId,
    meetingId,
    title,
    spaceSlug,
    consentMode,
    enableCrossMeetingVoiceprint: false,
    generatedAt: detail.meeting.updated_at || new Date().toISOString(),
    generationMode: detail.meeting.summary_status === "completed" ? "llm" : "heuristic_fallback",
    summary: effectiveSummary,
    decisions: [],
    actionItems,
    pagePayload: {
      spaceSlug,
      title: `${title} — 会议纪要`,
      markdown,
      metadata: {
        source: "server_meetings_v2",
        meetingId,
        consentMode,
        enableCrossMeetingVoiceprint: false,
      },
    },
    tableRows: actionItems.map((item) => ({
      title: item.title,
      owner: item.owner ?? "待认领",
      dueDate: item.dueDate ?? "",
      priority: item.priority,
      status: item.status,
      meetingTitle: title,
      sessionId: meetingId,
      sourceSegmentId: item.sourceSegmentId ?? "",
    })),
    memoryProposals: [],
  };
}

/**
 * Deterministic structured minutes builder mirroring `edge-audio/src/minutes.rs`
 * used as fallback when server LLM or native `audioBuildMinutesPayload` is unavailable.
 */
export function buildStructuredMinutesLocal(req: {
  sessionId?: string;
  title: string;
  spaceSlug: string;
  consentMode: ConsentMode;
  segments: TranscriptSegment[];
}): StructuredMeetingMinutesPayload {
  const sessionId = req.sessionId?.trim() || `cap-${Date.now()}`;
  const title = req.title.trim() || "Meeting Recording";
  const spaceSlug = req.spaceSlug.trim() || "default";
  const generatedAt = new Date().toISOString();

  const summaryLines: string[] = [];
  const decisions: string[] = [];
  const actionItems: MeetingActionItem[] = [];

  for (const seg of req.segments) {
    const text = seg.text.trim();
    if (!text) continue;
    if (summaryLines.length < 4) summaryLines.push(text);
    const lower = text.toLowerCase();
    if (
      lower.includes("decided") ||
      lower.includes("decision:") ||
      lower.includes("agreed to") ||
      text.includes("决定") ||
      text.includes("结论") ||
      text.includes("确定")
    ) {
      decisions.push(text);
    }
    if (
      lower.includes("todo") ||
      lower.includes("action:") ||
      lower.includes("follow up") ||
      lower.includes("will ") ||
      text.includes("待办") ||
      text.includes("跟进") ||
      text.includes("负责") ||
      text.includes("完成")
    ) {
      actionItems.push({
        title: text,
        owner: seg.speakerLabel ?? null,
        dueDate: null,
        priority: "medium",
        status: "open",
        sourceSegmentId: seg.segmentId,
      });
    }
  }

  const summary =
    summaryLines.length > 0
      ? summaryLines.join(" ")
      : `会议「${title}」已完成离线录音与分段记录。`;

  const pageMd = buildMinutesMarkdown(title, summary, decisions, actionItems);

  return {
    sessionId,
    title,
    spaceSlug,
    consentMode: req.consentMode,
    enableCrossMeetingVoiceprint: false,
    generatedAt,
    generationMode: "local_offline",
    summary,
    decisions,
    actionItems,
    pagePayload: {
      spaceSlug,
      title: `${title} — 会议纪要`,
      markdown: pageMd,
      metadata: {
        source: "desktop_meetings_offline",
        sessionId,
        consentMode: req.consentMode,
        enableCrossMeetingVoiceprint: false,
        generatedAt,
      },
    },
    tableRows: actionItems.map((item) => ({
      title: item.title,
      owner: item.owner ?? "待认领",
      dueDate: item.dueDate ?? "",
      priority: item.priority,
      status: item.status,
      meetingTitle: title,
      sessionId,
      sourceSegmentId: item.sourceSegmentId ?? "",
    })),
    memoryProposals: decisions.map((content) => ({
      spaceSlug,
      kind: "decision",
      content,
      sourceSessionId: sessionId,
      enableCrossMeetingVoiceprint: false,
    })),
  };
}
