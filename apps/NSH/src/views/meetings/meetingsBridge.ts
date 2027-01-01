/**
 * Typed bridge for Wave 1+ `fdbase-nshm/src/audio.rs`, `fdbase-nshm/src/speech.rs`,
 * and `edge-audio/src/minutes.rs` capabilities, combining `nativeBridge` with extended
 * native audio methods (`audioPause`, `audioResume`, `audioExportTranscript`,
 * `audioBuildMinutesPayload`, `audioMeetingSessions`, `audioComplianceNotice`) and
 * macOS on-device speech dictation (`speechDictationStatus/Start/Stop/Cancel`).
 *
 * PIPL Compliance Redline: `enableCrossMeetingVoiceprint` is permanently hard-locked to `false`.
 */
import * as rawFdbaseNative from "fdbase-native";
import { type NativeSpeechDictationStatus, nativeBridge } from "../../lib/native";
import type {
  AudioDevice,
  AudioSpoolItem,
  AudioStatus,
  EdgeEventEnvelope,
  GenerateMeetingMinutesResponse,
  MeetingConsentMode,
  MeetingDetail,
  MeetingMinutesTemplate,
  MeetingSegmentChannel,
  MeetingTranscriptSegmentDto,
  UpsertTranscriptSegmentItem,
} from "../../lib/types";

export type CaptureMode = "mic" | "system_and_mic";
export type ConsentMode = "explicit_banner" | "announced" | "local_private";
export type MinutesGenerationMode = "llm" | "heuristic_fallback" | "local_offline";

export interface ExtendedAudioStatus extends AudioStatus {
  active?: boolean;
  paused?: boolean;
  sessionId?: string | null;
  serverId?: string | null;
  startedAtMs?: number | null;
  tapFallbackReason?: string | null;
  meetingId?: string | null;
  lastSpoolId?: string | null;
  tccPermissionSuspected?: boolean;
}

export interface TranscriptSegment {
  segmentId: string;
  index: number;
  startMs: number;
  endMs: number;
  channel: "mic" | "system" | "dual_lr" | "mixed" | string;
  speakerLabel?: string | null;
  text: string;
  confidence?: number | null;
}

export interface MeetingTranscriptExport {
  sessionId: string;
  title: string;
  consentMode: string;
  enableCrossMeetingVoiceprint: false;
  generatedAt: string;
  durationMs: number;
  segmentCount: number;
  segments: TranscriptSegment[];
  markdown: string;
  filePath?: string | null;
}

export interface MeetingActionItem {
  title: string;
  owner?: string | null;
  dueDate?: string | null;
  priority: "low" | "medium" | "high" | string;
  status: string;
  sourceSegmentId?: string | null;
}

export interface StructuredMeetingMinutesPayload {
  sessionId: string;
  meetingId?: string | null;
  title: string;
  spaceSlug: string;
  consentMode: string;
  enableCrossMeetingVoiceprint: false;
  generatedAt: string;
  generationMode?: MinutesGenerationMode;
  template?: MeetingMinutesTemplate;
  syncedMemoryCount?: number;
  summary: string;
  decisions: string[];
  actionItems: MeetingActionItem[];
  pagePayload: {
    spaceSlug: string;
    title: string;
    markdown: string;
    metadata?: Record<string, unknown>;
  };
  tableRows: Record<string, unknown>[];
  memoryProposals: {
    spaceSlug: string;
    kind: string;
    content: string;
    sourceSessionId: string;
    enableCrossMeetingVoiceprint: false;
  }[];
}

export interface MeetingsAudioBridge {
  listDevices(): Promise<AudioDevice[]>;
  status(): Promise<ExtendedAudioStatus>;
  start(req: {
    mode: CaptureMode;
    consentMode: ConsentMode;
    enableCrossMeetingVoiceprint: false;
    deviceId?: string;
    encodeFlac?: boolean;
    title?: string;
    spaceSlug?: string;
    serverId?: string;
    meetingId?: string;
    targetProcessBundleId?: string;
  }): Promise<ExtendedAudioStatus>;
  pause(): Promise<ExtendedAudioStatus>;
  resume(): Promise<ExtendedAudioStatus>;
  stop(): Promise<ExtendedAudioStatus>;
  exportTranscript(req: {
    sessionId?: string;
    serverId?: string;
    spoolId?: string;
    title?: string;
    consentMode?: ConsentMode;
    segments?: TranscriptSegment[];
  }): Promise<MeetingTranscriptExport>;
  buildMinutesPayload(req: {
    sessionId?: string;
    title: string;
    spaceSlug: string;
    consentMode: ConsentMode;
    enableCrossMeetingVoiceprint: false;
    segments: TranscriptSegment[];
  }): Promise<StructuredMeetingMinutesPayload>;
  spoolList(serverId: string): Promise<AudioSpoolItem[]>;
  spoolRetry(serverId: string, id: string, meetingId?: string | null): Promise<void>;
  spoolDelete(serverId: string, id: string): Promise<void>;
  speechDictationStatus(): Promise<NativeSpeechDictationStatus>;
  speechDictationStart(opts?: { locale?: string }): Promise<NativeSpeechDictationStatus>;
  speechDictationStop(): Promise<NativeSpeechDictationStatus>;
  speechDictationCancel(): Promise<NativeSpeechDictationStatus>;
  complianceNotice(locale: string): string;
  onEvent(listener: (event: EdgeEventEnvelope) => void): () => void;
}

type RawEdgeApi = Record<string, (...args: unknown[]) => unknown>;

function getRawEdge(): RawEdgeApi | null {
  const mod = rawFdbaseNative as unknown as { Edge?: RawEdgeApi } | undefined;
  return mod?.Edge ?? null;
}

async function invokeRawOptional<T>(method: string, args: unknown[]): Promise<T | null> {
  const edge = getRawEdge();
  const fn = edge?.[method];
  if (typeof fn !== "function") return null;
  const result = await Promise.resolve(fn(...args));
  if (typeof result === "string") {
    try {
      return JSON.parse(result) as T;
    } catch {
      return result as unknown as T;
    }
  }
  return result as T;
}

export function formatDurationSec(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function formatTimestampMs(ms: number): string {
  return formatDurationSec(Math.floor(Math.max(0, ms) / 1000));
}

export function levelDbToPercent(levelDb: number | undefined): number {
  if (typeof levelDb !== "number" || !Number.isFinite(levelDb)) return 0;
  // Map [-60 dBFS, 0 dBFS] -> [0, 100]
  const clamped = Math.max(-60, Math.min(0, levelDb));
  return Math.round(((clamped + 60) / 60) * 100);
}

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
  const summary = meeting.summary_md?.trim() || detail.notes_md?.trim() || `会议「${title}」纪要已生成。`;
  const decisions = Array.isArray(resp.decisions) ? resp.decisions.filter((d) => d.trim().length > 0) : [];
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
    detail.notes_md?.trim() ||
    buildMinutesMarkdown(title, summary, decisions, actionItems);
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

const defaultMeetingsBridge: MeetingsAudioBridge = {
  listDevices: () => nativeBridge.audioListDevices(),
  status: () => nativeBridge.audioStatus() as Promise<ExtendedAudioStatus>,
  start: async (req) => {
    const payload = {
      ...req,
      encodeFlac: req.encodeFlac ?? true,
      enableCrossMeetingVoiceprint: false as const,
    };
    const raw = await invokeRawOptional<ExtendedAudioStatus>("audioStart", [
      JSON.stringify(payload),
    ]);
    if (raw) return raw;
    return (await nativeBridge.audioStart({
      mode: req.mode,
      consentMode: req.consentMode,
      enableCrossMeetingVoiceprint: false,
      deviceId: req.deviceId,
      encodeFlac: req.encodeFlac ?? true,
      title: req.title,
      spaceSlug: req.spaceSlug,
      serverId: req.serverId,
      meetingId: req.meetingId,
      targetProcessBundleId: req.targetProcessBundleId,
    })) as ExtendedAudioStatus;
  },
  pause: async () => {
    const raw = await invokeRawOptional<ExtendedAudioStatus>("audioPause", []);
    if (raw) return raw;
    const current = await nativeBridge.audioStatus();
    return { ...current, paused: true };
  },
  resume: async () => {
    const raw = await invokeRawOptional<ExtendedAudioStatus>("audioResume", []);
    if (raw) return raw;
    const current = await nativeBridge.audioStatus();
    return { ...current, paused: false };
  },
  stop: () => nativeBridge.audioStop() as Promise<ExtendedAudioStatus>,
  exportTranscript: async (req) => {
    const raw = await invokeRawOptional<MeetingTranscriptExport>("audioExportTranscript", [
      JSON.stringify(req),
    ]);
    if (raw) return raw;
    const segs = req.segments ?? [];
    const durationMs = segs.reduce((max, s) => Math.max(max, s.endMs), 0);
    const sid = req.sessionId ?? `cap-${Date.now()}`;
    const title = req.title ?? "Meeting Recording";
    const lines = segs.map(
      (s) =>
        `- **[${formatTimestampMs(s.startMs)}] ${s.speakerLabel || s.channel}**: ${s.text}`,
    );
    return {
      sessionId: sid,
      title,
      consentMode: req.consentMode ?? "explicit_banner",
      enableCrossMeetingVoiceprint: false,
      generatedAt: new Date().toISOString(),
      durationMs,
      segmentCount: segs.length,
      segments: segs,
      markdown: `# ${title}\n\n${lines.join("\n")}`,
      filePath: null,
    };
  },
  buildMinutesPayload: async (req) => {
    const raw = await invokeRawOptional<StructuredMeetingMinutesPayload>(
      "audioBuildMinutesPayload",
      [JSON.stringify({ ...req, enableCrossMeetingVoiceprint: false })],
    );
    if (raw) return { ...raw, generationMode: "local_offline" };
    return buildStructuredMinutesLocal(req);
  },
  spoolList: (serverId) => nativeBridge.audioSpoolList(serverId),
  spoolRetry: (serverId, id, meetingId) =>
    nativeBridge.audioSpoolRetry(serverId, id, meetingId ?? null),
  spoolDelete: (serverId, id) => nativeBridge.audioSpoolDelete(serverId, id),
  speechDictationStatus: async () => {
    try {
      return await nativeBridge.speechDictationStatus();
    } catch {
      return {
        available: false,
        active: false,
        generation: 0,
        backend: "unavailable",
        locale: null,
        transcript: "",
        helperPath: null,
      };
    }
  },
  speechDictationStart: (opts) => nativeBridge.speechDictationStart(opts),
  speechDictationStop: () => nativeBridge.speechDictationStop(),
  speechDictationCancel: () => nativeBridge.speechDictationCancel(),
  complianceNotice: (locale) => {
    const edge = getRawEdge();
    if (typeof edge?.audioComplianceNotice === "function") {
      try {
        const txt = edge.audioComplianceNotice(locale);
        if (typeof txt === "string" && txt.trim()) return txt;
      } catch {
        // fallback below
      }
    }
    return locale.startsWith("zh")
      ? "PIPL 录音合规提示：录音前请明确告知所有参会人；跨会议声纹识别已永久锁定关闭，音频默认采用无损 FLAC 压缩并优先落盘本机离线队列。"
      : "PIPL Recording Notice: Please inform all participants before recording. Cross-meeting voiceprint is permanently locked off and audio uses lossless FLAC saved to local spool by default.";
  },
  onEvent: (listener) => {
    try {
      return nativeBridge.onEvent(listener);
    } catch {
      return () => {};
    }
  },
};

let activeMeetingsBridge: MeetingsAudioBridge = defaultMeetingsBridge;

export function setMeetingsBridgeForTest(mock: Partial<MeetingsAudioBridge> | null): void {
  activeMeetingsBridge = mock ? { ...defaultMeetingsBridge, ...mock } : defaultMeetingsBridge;
}

export const meetingsBridge: MeetingsAudioBridge = new Proxy({} as MeetingsAudioBridge, {
  get(_target, prop) {
    return (activeMeetingsBridge as unknown as Record<string | symbol, unknown>)[prop];
  },
});
