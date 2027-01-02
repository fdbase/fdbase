/**
 * Enhanced message parsing, `<think>` extraction, unified `tool_trace`/`trace`
 * step normalization, user quote block extraction, local-day date dividers,
 * and summarizer message detection for `BotsView`.
 */
import type { BotThreadMessage } from "../../lib/types";
import { normalizeToolStepStatus, type ToolTraceStep } from "./MessageRichBlocks";

export interface UnifiedToolStep extends ToolTraceStep {
  args?: unknown;
  output?: unknown;
  error?: string | null;
  durationMs?: number | null;
  botId?: string | null;
}

export type BotRichSegment =
  | { kind: "text"; content: string }
  | { kind: "code"; language: string; meta?: string; code: string }
  | { kind: "tool_trace"; steps: UnifiedToolStep[] };

export interface ParsedBotMessage {
  thinking: string;
  thinkingUnclosed: boolean;
  segments: BotRichSegment[];
  toolSteps: UnifiedToolStep[];
  cleanText: string;
  mentions: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractDurationMs(obj: Record<string, unknown>): number | null {
  const raw = obj.duration_ms ?? obj.durationMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

function parseUnifiedStepObject(
  obj: Record<string, unknown>,
  index: number,
): UnifiedToolStep | null {
  const toolName = String(
    obj.tool_name ?? obj.toolName ?? obj.name ?? "tool",
  ).trim();
  const summary = String(
    obj.summary ?? obj.message ?? obj.label ?? toolName,
  ).trim();
  if (!summary && !toolName) return null;

  const approvalRaw = obj.approval_id ?? obj.approvalId;
  const errorRaw = obj.error ?? obj.error_message ?? obj.errorMessage;
  const errorStr =
    typeof errorRaw === "string" && errorRaw.trim().length > 0
      ? errorRaw.trim()
      : null;

  const explicitStatus = obj.status !== undefined ? String(obj.status) : null;
  const inferredStatus = explicitStatus
    ? normalizeToolStepStatus(explicitStatus)
    : errorStr
      ? "failed"
      : approvalRaw
        ? "pending_approval"
        : "completed";

  const step: UnifiedToolStep = {
    id: String(obj.id ?? `step-${index}-${toolName || "tool"}`),
    toolName: toolName || "tool",
    summary: summary || toolName || "tool",
    status: inferredStatus,
    approvalId: approvalRaw ? String(approvalRaw) : null,
    ...(obj.args !== undefined ? { args: obj.args } : {}),
    ...(obj.input !== undefined && obj.args === undefined
      ? { args: obj.input }
      : {}),
    ...(obj.output !== undefined ? { output: obj.output } : {}),
    ...(obj.result !== undefined && obj.output === undefined
      ? { output: obj.result }
      : {}),
    ...(errorStr !== null ? { error: errorStr } : {}),
    ...(extractDurationMs(obj) !== null
      ? { durationMs: extractDurationMs(obj) }
      : {}),
    ...(typeof obj.bot_id === "string"
      ? { botId: obj.bot_id }
      : typeof obj.botId === "string"
        ? { botId: obj.botId }
        : {}),
  };

  return step;
}

function parseUnifiedTraceBlock(raw: string): UnifiedToolStep[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  // 1. JSON array / object / `{ steps: [...] }`
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.steps)
        ? parsed.steps
        : isRecord(parsed)
          ? [parsed]
          : [];
    const steps: UnifiedToolStep[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (isRecord(item)) {
        const step = parseUnifiedStepObject(item, i);
        if (step) steps.push(step);
      }
    }
    if (steps.length > 0) return steps;
  } catch {
    // fall through to JSONL / plain text
  }

  // 2. JSONL or plain line trace
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const steps: UnifiedToolStep[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) {
          const step = parseUnifiedStepObject(parsed, i);
          if (step) {
            steps.push(step);
            continue;
          }
        }
      } catch {
        // treat as plain line
      }
    }

    const cleaned = line.replace(/^[-*•]\s*/, "");
    let status: UnifiedToolStep["status"] = "completed";
    let approvalId: string | null = null;
    let body = cleaned;

    const tagMatch = /^\[([a-zA-Z0-9_-]+)(?::([^\]]+))?\]\s*(.*)$/.exec(cleaned);
    if (tagMatch) {
      status = normalizeToolStepStatus(tagMatch[1]);
      if (tagMatch[2]) approvalId = tagMatch[2].trim();
      body = tagMatch[3].trim();
    }

    const approvalInline = /approval_id[=:]\s*([a-zA-Z0-9_-]+)/i.exec(body);
    if (approvalInline && !approvalId) {
      approvalId = approvalInline[1];
    }

    let toolName = "tool";
    let summary = body;
    const colonIdx = body.indexOf(": ");
    if (
      colonIdx > 0 &&
      colonIdx <= 40 &&
      /^[a-zA-Z0-9_.-]+$/.test(body.slice(0, colonIdx))
    ) {
      toolName = body.slice(0, colonIdx);
      summary = body.slice(colonIdx + 2).trim();
    }

    if (summary) {
      steps.push({
        id: `step-${i}-${toolName}`,
        toolName,
        summary,
        status: approvalId && status === "completed" ? "pending_approval" : status,
        approvalId,
      });
    }
  }
  return steps;
}

function extractThinkBlocks(raw: string): {
  thinking: string;
  thinkingUnclosed: boolean;
  remainder: string;
} {
  if (!raw) {
    return { thinking: "", thinkingUnclosed: false, remainder: "" };
  }

  const thinkParts: string[] = [];
  let thinkingUnclosed = false;

  // Replace closed <think>...</think> blocks first (case-insensitive)
  let remainder = raw.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thinkParts.push(trimmed);
    return "";
  });

  // Check for an unclosed streaming <think> block at the tail
  const unclosedIdx = remainder.search(/<think>/i);
  if (unclosedIdx >= 0) {
    thinkingUnclosed = true;
    const tail = remainder.slice(unclosedIdx + "<think>".length).trim();
    if (tail) thinkParts.push(tail);
    remainder = remainder.slice(0, unclosedIdx);
  }

  return {
    thinking: thinkParts.join("\n\n").trim(),
    thinkingUnclosed,
    remainder: remainder.trim(),
  };
}

function extractMentionsFromText(text: string): string[] {
  const mentions: string[] = [];
  const seen = new Set<string>();
  const re = /(^|[^a-zA-Z0-9_-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,47})/g;
  let match = re.exec(text);
  while (match !== null) {
    const slug = match[2].toLowerCase();
    if (!seen.has(slug)) {
      seen.add(slug);
      mentions.push(slug);
    }
    match = re.exec(text);
  }
  return mentions;
}

/** Strips fenced ```harness_status``` blocks when producing clean copy/preview/mention text. */
export function stripHarnessStatusFences(text: string): string {
  if (!text) return "";
  return text.replace(/```harness_status[\s\S]*?```/gi, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Parses a bot message into structured thinking, rich segments (`text`, `code` with
 * optional fence metadata, `tool_trace` supporting both `tool_trace` and `trace` fences),
 * flattened `toolSteps`, stripped `cleanText` (safe for copy/preview), and `@mentions`.
 */
export function parseBotMessageContent(raw: string): ParsedBotMessage {
  const { thinking, thinkingUnclosed, remainder } = extractThinkBlocks(raw ?? "");
  if (!remainder) {
    return {
      thinking,
      thinkingUnclosed,
      segments: [],
      toolSteps: [],
      cleanText: "",
      mentions: [],
    };
  }

  const lines = remainder.split(/\r?\n/);
  const segments: BotRichSegment[] = [];
  const toolSteps: UnifiedToolStep[] = [];
  const cleanParts: string[] = [];

  let textBuf: string[] = [];
  let inFence = false;
  let fenceLang = "";
  let fenceMeta = "";
  let fenceBuf: string[] = [];

  const flushText = () => {
    const joined = textBuf.join("\n").trim();
    if (joined) {
      segments.push({ kind: "text", content: joined });
      cleanParts.push(joined);
    }
    textBuf = [];
  };

  const flushFence = () => {
    const body = fenceBuf.join("\n");
    const lang = fenceLang.trim();
    const lowerLang = lang.toLowerCase();
    if (lowerLang === "tool_trace" || lowerLang === "trace") {
      const steps = parseUnifiedTraceBlock(body);
      if (steps.length > 0) {
        segments.push({ kind: "tool_trace", steps });
        toolSteps.push(...steps);
      }
    } else {
      const meta = fenceMeta.trim();
      segments.push({
        kind: "code",
        language: lang || "text",
        ...(meta ? { meta } : {}),
        code: body,
      });
      const fenceHeader = lang ? (meta ? `${lang} ${meta}` : lang) : "";
      cleanParts.push(`\`\`\`${fenceHeader}\n${body}\n\`\`\``);
    }
    fenceBuf = [];
    fenceLang = "";
    fenceMeta = "";
    inFence = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inFence) {
      const openMatch = /^```([^\s`]*)(?:\s+(.*))?$/.exec(trimmed);
      if (openMatch && trimmed.startsWith("```")) {
        flushText();
        inFence = true;
        fenceLang = openMatch[1] ?? "";
        fenceMeta = openMatch[2] ?? "";
        fenceBuf = [];
        continue;
      }
      textBuf.push(line);
    } else if (/^```\s*$/.test(trimmed)) {
      flushFence();
    } else {
      fenceBuf.push(line);
    }
  }

  if (inFence) {
    flushFence();
  } else {
    flushText();
  }

  const cleanText = cleanParts.join("\n\n").trim();
  const mentions = extractMentionsFromText(stripHarnessStatusFences(cleanText));

  return {
    thinking,
    thinkingUnclosed,
    segments,
    toolSteps,
    cleanText,
    mentions,
  };
}

/**
 * Extracts `> quote` lines from a user message so the UI can render a styled quote card
 * instead of raw `>` Markdown prefixes.
 */
export function extractUserQuoteBlocks(raw: string): {
  quotes: string[];
  body: string;
} {
  if (!raw) return { quotes: [], body: "" };
  const lines = raw.split(/\r?\n/);
  const quotes: string[] = [];
  const bodyLines: string[] = [];

  for (const line of lines) {
    const match = /^\s*>\s?(.*)$/.exec(line);
    if (match) {
      const q = match[1].trim();
      if (q) quotes.push(q);
    } else {
      bodyLines.push(line);
    }
  }

  return {
    quotes,
    body: bodyLines.join("\n").trim(),
  };
}

export type DateDividerTimelineItem<T> =
  | { kind: "divider"; id: string; dateKey: string; label: string }
  | { kind: "message"; id: string; message: T };

function toLocalDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDividerLabel(
  d: Date,
  now: Date,
  locale: string,
): string {
  const todayKey = toLocalDateKey(now);
  const yesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
  );
  const yesterdayKey = toLocalDateKey(yesterday);
  const targetKey = toLocalDateKey(d);

  if (targetKey === todayKey) {
    if (locale === "ja") return "今日";
    if (locale === "ko") return "오늘";
    return locale === "en" ? "Today" : "今天";
  }
  if (targetKey === yesterdayKey) {
    if (locale === "ja") return "昨日";
    if (locale === "ko") return "어제";
    return locale === "en" ? "Yesterday" : "昨天";
  }

  const sameYear = d.getFullYear() === now.getFullYear();
  if (locale === "en") {
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const base = `${months[d.getMonth()]} ${d.getDate()}`;
    return sameYear ? base : `${base}, ${d.getFullYear()}`;
  }
  if (locale === "ko") {
    const base = `${d.getMonth() + 1}월 ${d.getDate()}일`;
    return sameYear ? base : `${d.getFullYear()}년 ${base}`;
  }
  const base = `${d.getMonth() + 1}月${d.getDate()}日`;
  return sameYear ? base : `${d.getFullYear()}年${base}`;
}

/**
 * Inserts local calendar-day divider items (`今天` / `昨天` / `M月D日`, or `Today` / `Yesterday` / `Mon D`)
 * into a chronological message list.
 */
export function insertDateDividers<
  T extends { id: string; created_at: string },
>(
  messages: readonly T[],
  locale: string = "zh-CN",
  now = new Date(),
): DateDividerTimelineItem<T>[] {
  const items: DateDividerTimelineItem<T>[] = [];
  let lastDateKey = "";

  for (const message of messages) {
    const parsed = new Date(message.created_at);
    if (!Number.isNaN(parsed.getTime())) {
      const dateKey = toLocalDateKey(parsed);
      if (dateKey !== lastDateKey) {
        lastDateKey = dateKey;
        items.push({
          kind: "divider",
          id: `divider-${dateKey}`,
          dateKey,
          label: formatDividerLabel(parsed, now, locale),
        });
      }
    }
    items.push({ kind: "message", id: message.id, message });
  }

  return items;
}

/** Returns `true` when a thread message is a deterministic room summary from a summarizer bot. */
export function isBotSummaryMessage(msg: BotThreadMessage): boolean {
  return Boolean(msg.is_summary);
}
