export interface MeetingSegmentLike {
  id: string;
  speaker_id?: string;
  speaker_name?: string;
  start_ms: number;
  end_ms: number;
  text: string;
  edited?: boolean;
}

export interface MeetingSpeakerStatLike {
  speaker_id: string;
  name: string;
  duration_ms: number;
  ratio: number;
  turns: number;
}

export interface MeetingChapterLike {
  id: string;
  title: string;
  summary?: string;
  start_ms: number;
  end_ms?: number;
}

export interface MeetingActionLike {
  id?: string;
  title?: string;
  task?: string;
  owner?: string;
  assignee?: string;
  due?: string;
  due_date?: string;
  priority?: string;
  timestamp?: string;
  start_ms?: number;
  status?: string;
}

export type MeetingPresetTemplateKey = "general" | "sales" | "review" | "interview" | "weekly";

export const MEETING_PRESET_TEMPLATES = [
  { key: "general", labelKey: "meetings.ext.template.general" },
  { key: "sales", labelKey: "meetings.ext.template.sales" },
  { key: "review", labelKey: "meetings.ext.template.review" },
  { key: "interview", labelKey: "meetings.ext.template.interview" },
  { key: "weekly", labelKey: "meetings.ext.template.weekly" },
] as const;

/** Restrained, low-saturation semantic dot/bar tokens for speaker differentiation (light & dark safe). */
export const SPEAKER_SWATCHES: ReadonlyArray<{
  dot: string;
  bar: string;
  chip: string;
}> = [
  {
    dot: "bg-[var(--tone-ink)]",
    bar: "bg-[var(--tone-ink)]",
    chip: "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]",
  },
  {
    dot: "bg-[var(--tone-info)]",
    bar: "bg-[var(--tone-info)]",
    chip: "bg-[var(--tone-info-soft)] text-[var(--tone-info-ink)]",
  },
  {
    dot: "bg-[var(--tone-success)]",
    bar: "bg-[var(--tone-success)]",
    chip: "bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)]",
  },
  {
    dot: "bg-[var(--tone-warning)]",
    bar: "bg-[var(--tone-warning)]",
    chip: "bg-[var(--tone-warning-soft)] text-[var(--tone-warning-ink)]",
  },
  {
    dot: "bg-[var(--tone-accent)]",
    bar: "bg-[var(--tone-accent)]",
    chip: "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]",
  },
  {
    dot: "bg-[var(--tone-ink-muted)]",
    bar: "bg-[var(--tone-ink-muted)]",
    chip: "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
  },
];

export function getSpeakerSwatch(index: number) {
  const safeIdx = Math.abs(index) % SPEAKER_SWATCHES.length;
  return SPEAKER_SWATCHES[safeIdx];
}

/**
 * Parses timestamps in multiple formats to milliseconds:
 * - Numeric milliseconds (e.g. `62000`, `"62000"`, `"t=62000"`, `"5000ms"`)
 * - Seconds with suffix or decimal (e.g. `"12.5s"`, `"12.5"`)
 * - Timecodes (`"01:02"`, `"01:02.500"`, `"00:01:02,350"`, `"1:02:03"`)
 */
export function parseTimestampToMs(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.round(raw);
  }
  const clean = raw
    .trim()
    .replace(/^#/, "")
    .replace(/^t=/i, "")
    .replace(/^\[|\]$/g, "")
    .trim();
  if (!clean) return null;

  if (/^\d+(?:\.\d+)?ms$/i.test(clean)) {
    const val = Number.parseFloat(clean.slice(0, -2));
    return Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
  }

  if (/^\d+(?:\.\d+)?s$/i.test(clean)) {
    const val = Number.parseFloat(clean.slice(0, -1));
    return Number.isFinite(val) && val >= 0 ? Math.round(val * 1000) : null;
  }

  if (/^\d+$/.test(clean)) {
    const val = Number.parseInt(clean, 10);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }

  if (/^\d+\.\d+$/.test(clean)) {
    const val = Number.parseFloat(clean);
    return Number.isFinite(val) && val >= 0 ? Math.round(val * 1000) : null;
  }

  const normalized = clean.replace(",", ".");
  const parts = normalized.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;

  const last = Number.parseFloat(parts[parts.length - 1]);
  const head = parts.slice(0, -1).map((p) => Number.parseInt(p, 10));
  if (!Number.isFinite(last) || last < 0 || head.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  if (parts.length === 2) {
    return Math.round((head[0] * 60 + last) * 1000);
  }
  return Math.round((head[0] * 3600 + head[1] * 60 + last) * 1000);
}

export function formatMsToTimecode(
  ms: number,
  opts?: { alwaysHours?: boolean; msSeparator?: "." | "," | null },
): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  const totalSec = Math.floor(safe / 1000);
  const remMs = safe % 1000;
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  const base =
    opts?.alwaysHours || hrs > 0
      ? `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
      : `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

  if (opts?.msSeparator) {
    return `${base}${opts.msSeparator}${String(remMs).padStart(3, "0")}`;
  }
  return base;
}

export function formatDurationHuman(ms: number, isZh: boolean): string {
  const safeSec = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 0;
  const hrs = Math.floor(safeSec / 3600);
  const mins = Math.floor((safeSec % 3600) / 60);
  const secs = safeSec % 60;

  if (hrs > 0) {
    return isZh ? `${hrs}小时${mins}分` : `${hrs}h ${mins}m`;
  }
  if (mins > 0) {
    return isZh ? `${mins}分${secs > 0 ? `${secs}秒` : ""}` : `${mins}m ${secs}s`;
  }
  return isZh ? `${secs}秒` : `${secs}s`;
}

export function stripAnchorComments(raw: string): string {
  return raw.replace(/<!--\s*anchor:\s*[^>]+\s*-->/gi, "");
}

export function extractAnchorsFromMarkdown(md: string): { cleanMd: string; anchors: string[] } {
  const anchors: string[] = [];
  const anchorCommentRe = /<!--\s*anchor:\s*t=([0-9:.,]+)\s*-->/gi;
  const bracketTimeRe = /\[(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\]/g;

  const cleanMd = md.replace(anchorCommentRe, (_m, ts: string) => {
    if (!anchors.includes(ts)) anchors.push(ts);
    return "";
  });

  for (const m of cleanMd.matchAll(bracketTimeRe)) {
    const ts = m[1];
    if (ts && !anchors.includes(ts)) anchors.push(ts);
  }
  return { cleanMd: cleanMd.trim(), anchors };
}

/**
 * Removes trailing or embedded markdown Action Items heading section when structured
 * action items are already rendered in the dedicated Action Items tab, preventing duplication.
 */
export function stripActionItemsMarkdownSection(md: string): string {
  if (!md.trim()) return "";
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  let skipLevel = 2;

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim().toLowerCase();
      const isActionHeading =
        /^(action items|next steps|todos?|follow[- ]?ups?|行动项|提炼行动项|待办事项|后续待办)/.test(
          title,
        );
      if (isActionHeading) {
        skipping = true;
        skipLevel = level;
        continue;
      }
      if (skipping && level <= skipLevel) {
        skipping = false;
      }
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Converts structured backend segments (preferred) or legacy plain/markdown transcript text
 * into clean interactive segments with zero leaked HTML anchor comments or raw markdown markers.
 */
export function normalizeTranscriptSegments(
  segments: ReadonlyArray<MeetingSegmentLike> | null | undefined,
  fallbackTranscriptMd?: string | null,
): MeetingSegmentLike[] {
  if (segments && segments.length > 0) {
    return segments
      .map((seg, idx) => {
        const startMs =
          Number.isFinite(seg.start_ms) && seg.start_ms >= 0 ? Math.round(seg.start_ms) : 0;
        const endMs =
          Number.isFinite(seg.end_ms) && seg.end_ms >= startMs
            ? Math.round(seg.end_ms)
            : startMs + 3000;
        const cleanText = stripAnchorComments(seg.text ?? "").trim();
        const speakerName = (seg.speaker_name || seg.speaker_id || "").trim();
        return {
          id: seg.id || `seg-${idx}`,
          speaker_id: seg.speaker_id || speakerName || undefined,
          speaker_name: speakerName || undefined,
          start_ms: startMs,
          end_ms: endMs,
          text: cleanText,
          edited: seg.edited,
        };
      })
      .filter((s) => s.text.length > 0);
  }

  if (!fallbackTranscriptMd || !fallbackTranscriptMd.trim()) return [];

  const rawLines = fallbackTranscriptMd.split(/\r?\n/);
  const parsed: MeetingSegmentLike[] = [];
  let pendingAnchorMs: number | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i].trim();
    if (!rawLine) continue;

    // Extract any HTML anchor comment timestamp on this line
    const commentMatch = rawLine.match(/<!--\s*anchor:\s*t=([0-9:.,]+)\s*-->/i);
    if (commentMatch) {
      const parsedMs = parseTimestampToMs(commentMatch[1]);
      if (parsedMs !== null) pendingAnchorMs = parsedMs;
    }

    const stripped = stripAnchorComments(rawLine).trim();
    if (!stripped) continue;

    // Skip pure markdown headings like `# Transcript`
    if (/^#{1,3}\s+/.test(stripped) && parsed.length === 0 && !/\d{1,2}:\d{2}/.test(stripped)) {
      continue;
    }

    let startMs: number | null = null;
    let speakerName = "";
    let body = stripped;

    // Pattern 1: **[00:00:02] Speaker 2**: text  OR  [00:00:02] Speaker 2: text
    const boldBracket = body.match(
      /^(?:-\s*)?(?:\*\*)?\[(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\]\s*([^:*\]]+?)(?:\*\*)?\s*[:：]\s*(.+)$/,
    );
    if (boldBracket) {
      startMs = parseTimestampToMs(boldBracket[1]);
      speakerName = boldBracket[2].replace(/\*\*/g, "").trim();
      body = boldBracket[3].trim();
    } else {
      // Pattern 2: [00:00:02] text  OR  00:02 text
      const tsOnly = body.match(
        /^(?:-\s*)?(?:\*\*)?\[?(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\]?(?:\*\*)?\s+(.+)$/,
      );
      if (tsOnly) {
        startMs = parseTimestampToMs(tsOnly[1]);
        body = tsOnly[2].trim();
        // Check if body starts with `Speaker 1: ...`
        const spk = body.match(/^(?:\*\*)?([^\n:：]{1,32})(?:\*\*)?\s*[:：]\s*(.+)$/);
        if (spk) {
          speakerName = spk[1].trim();
          body = spk[2].trim();
        }
      } else {
        // Pattern 3: Speaker 1: text
        const spkOnly = body.match(/^(?:-\s*)?(?:\*\*)?([^\n:：]{1,32})(?:\*\*)?\s*[:：]\s*(.+)$/);
        if (spkOnly) {
          speakerName = spkOnly[1].trim();
          body = spkOnly[2].trim();
        }
      }
    }

    const resolvedStart =
      startMs ??
      pendingAnchorMs ??
      (parsed.length > 0 ? parsed[parsed.length - 1].start_ms + 4000 : 0);
    pendingAnchorMs = null;

    parsed.push({
      id: `line-${i}`,
      speaker_id: speakerName || undefined,
      speaker_name: speakerName || undefined,
      start_ms: resolvedStart,
      end_ms: resolvedStart + 4000,
      text: body,
    });
  }

  // Refine end_ms using next segment's start_ms where monotonic
  for (let i = 0; i < parsed.length - 1; i += 1) {
    const nextStart = parsed[i + 1].start_ms;
    if (nextStart > parsed[i].start_ms) {
      parsed[i].end_ms = nextStart;
    }
  }

  return parsed;
}

export function computeSpeakerStats(
  segments: ReadonlyArray<MeetingSegmentLike>,
  serverStats?: ReadonlyArray<MeetingSpeakerStatLike> | null,
): MeetingSpeakerStatLike[] {
  if (serverStats && serverStats.length > 0) {
    return [...serverStats].sort((a, b) => b.duration_ms - a.duration_ms);
  }
  const map = new Map<string, { name: string; duration_ms: number; turns: number }>();
  let totalMs = 0;
  for (const seg of segments) {
    const name = (seg.speaker_name || seg.speaker_id || "").trim();
    if (!name) continue;
    const dur = Math.max(500, seg.end_ms - seg.start_ms);
    const existing = map.get(name);
    if (existing) {
      existing.duration_ms += dur;
      existing.turns += 1;
    } else {
      map.set(name, { name, duration_ms: dur, turns: 1 });
    }
    totalMs += dur;
  }
  const denom = totalMs > 0 ? totalMs : 1;
  return Array.from(map.values())
    .map((entry) => ({
      speaker_id: entry.name,
      name: entry.name,
      duration_ms: entry.duration_ms,
      ratio: entry.duration_ms / denom,
      turns: entry.turns,
    }))
    .sort((a, b) => b.duration_ms - a.duration_ms);
}

/**
 * Finds the segment index active at `currentMs`.
 */
export function findActiveSegmentIndex(
  segments: ReadonlyArray<MeetingSegmentLike>,
  currentMs: number,
): number {
  if (segments.length === 0 || !Number.isFinite(currentMs) || currentMs < 0) return -1;
  let lastPreceding = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (currentMs >= seg.start_ms && currentMs < seg.end_ms) {
      return i;
    }
    if (seg.start_ms <= currentMs) {
      lastPreceding = i;
    }
  }
  return lastPreceding;
}

/**
 * Finds closest segment index for a timestamp string or ms value.
 */
export function findClosestSegmentIndex(
  segments: ReadonlyArray<MeetingSegmentLike>,
  targetMs: number,
): number {
  if (segments.length === 0 || !Number.isFinite(targetMs)) return -1;
  const exact = findActiveSegmentIndex(segments, targetMs);
  if (exact >= 0) return exact;

  let bestIdx = 0;
  let bestDist = Math.abs(segments[0].start_ms - targetMs);
  for (let i = 1; i < segments.length; i += 1) {
    const dist = Math.abs(segments[i].start_ms - targetMs);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Computes silence ranges between consecutive segments whose gap exceeds `minGapMs`.
 */
export function computeSilenceRanges(
  segments: ReadonlyArray<MeetingSegmentLike>,
  minGapMs = 1500,
): Array<{ startSec: number; endSec: number }> {
  const ranges: Array<{ startSec: number; endSec: number }> = [];
  for (let i = 0; i < segments.length - 1; i += 1) {
    const gap = segments[i + 1].start_ms - segments[i].end_ms;
    if (gap >= minGapMs) {
      ranges.push({
        startSec: segments[i].end_ms / 1000,
        endSec: segments[i + 1].start_ms / 1000,
      });
    }
  }
  return ranges;
}

export function findSearchMatchIndices(
  segments: ReadonlyArray<MeetingSegmentLike>,
  query: string,
): number[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: number[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.text.toLowerCase().includes(q) || (seg.speaker_name ?? "").toLowerCase().includes(q)) {
      hits.push(i);
    }
  }
  return hits;
}

export function splitHighlightParts(
  text: string,
  query: string,
): Array<{ text: string; hit: boolean }> {
  const q = query.trim();
  if (!q) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;

  while (cursor < text.length) {
    const idx = lower.indexOf(needle, cursor);
    if (idx === -1) {
      out.push({ text: text.slice(cursor), hit: false });
      break;
    }
    if (idx > cursor) {
      out.push({ text: text.slice(cursor, idx), hit: false });
    }
    out.push({ text: text.slice(idx, idx + q.length), hit: true });
    cursor = idx + q.length;
  }
  return out;
}

export function buildExportSrt(segments: ReadonlyArray<MeetingSegmentLike>): string {
  return segments
    .map((seg, idx) => {
      const start = formatMsToTimecode(seg.start_ms, { alwaysHours: true, msSeparator: "," });
      const end = formatMsToTimecode(Math.max(seg.end_ms, seg.start_ms + 1000), {
        alwaysHours: true,
        msSeparator: ",",
      });
      const prefix = seg.speaker_name ? `${seg.speaker_name}: ` : "";
      return `${idx + 1}\n${start} --> ${end}\n${prefix}${seg.text}`;
    })
    .join("\n\n");
}

export function buildExportVtt(segments: ReadonlyArray<MeetingSegmentLike>): string {
  const cues = segments
    .map((seg) => {
      const start = formatMsToTimecode(seg.start_ms, { alwaysHours: true, msSeparator: "." });
      const end = formatMsToTimecode(Math.max(seg.end_ms, seg.start_ms + 1000), {
        alwaysHours: true,
        msSeparator: ".",
      });
      const prefix = seg.speaker_name ? `<v ${seg.speaker_name}>` : "";
      return `${start} --> ${end}\n${prefix}${seg.text}`;
    })
    .join("\n\n");
  return `WEBVTT\n\n${cues}`;
}

export function buildExportMarkdown(input: {
  title: string;
  notesMd?: string;
  enhancedMd?: string;
  chapters?: ReadonlyArray<MeetingChapterLike>;
  actionItems?: ReadonlyArray<MeetingActionLike>;
  segments?: ReadonlyArray<MeetingSegmentLike>;
  labels?: {
    notes: string;
    summary: string;
    chapters: string;
    actionItems: string;
    transcript: string;
  };
}): string {
  const labels = input.labels ?? {
    notes: "Notes",
    summary: "AI Summary",
    chapters: "Chapters",
    actionItems: "Action Items",
    transcript: "Transcript",
  };
  const parts: string[] = [`# ${input.title}`];

  if (input.chapters && input.chapters.length > 0) {
    const chLines = input.chapters.map((ch) => {
      const ts = formatMsToTimecode(ch.start_ms);
      return `- [${ts}] **${ch.title}**${ch.summary ? ` — ${ch.summary}` : ""}`;
    });
    parts.push(`## ${labels.chapters}\n\n${chLines.join("\n")}`);
  }

  if (input.enhancedMd && input.enhancedMd.trim()) {
    parts.push(`## ${labels.summary}\n\n${stripAnchorComments(input.enhancedMd).trim()}`);
  }

  if (input.actionItems && input.actionItems.length > 0) {
    const aiLines = input.actionItems.map((item) => {
      const mark = item.status === "done" ? "x" : " ";
      const text = item.title || item.task || "—";
      const meta = [
        item.owner || item.assignee ? `@${item.owner || item.assignee}` : "",
        item.due_date || item.due ? `(${item.due_date || item.due})` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `- [${mark}] ${text}${meta ? ` ${meta}` : ""}`;
    });
    parts.push(`## ${labels.actionItems}\n\n${aiLines.join("\n")}`);
  }

  if (input.notesMd && input.notesMd.trim()) {
    parts.push(`## ${labels.notes}\n\n${input.notesMd.trim()}`);
  }

  if (input.segments && input.segments.length > 0) {
    const segLines = input.segments.map((seg) => {
      const ts = formatMsToTimecode(seg.start_ms);
      const spk = seg.speaker_name ? ` **${seg.speaker_name}**:` : "";
      return `- [${ts}]${spk} ${seg.text}`;
    });
    parts.push(`## ${labels.transcript}\n\n${segLines.join("\n")}`);
  }

  return parts.join("\n\n");
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function detectTranscriptFormat(
  name: string,
): "srt" | "vtt" | "markdown" | "json" | "plain" {
  const lower = name.toLowerCase();
  if (lower.endsWith(".srt")) return "srt";
  if (lower.endsWith(".vtt")) return "vtt";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  return "plain";
}

export function triggerBlobDownload(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Prevents backend default Chinese ASR hint strings from leaking into non-Chinese UI locales.
 */
export function resolveAsrUnconfiguredHint(
  hint: string | undefined,
  isZh: boolean,
  localizedFallback: string,
): string {
  const trimmed = hint?.trim();
  if (!trimmed) return localizedFallback;
  if (!isZh && /[\u4e00-\u9fff]/.test(trimmed)) {
    return localizedFallback;
  }
  return trimmed;
}
