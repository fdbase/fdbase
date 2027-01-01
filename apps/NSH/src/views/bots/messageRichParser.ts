/**
 * messageRichParser — Pure Markdown/tool_trace/file-link parsers & helpers
 * shared by `MessageRichBlocks.tsx` (`ZC-03`, `ZC-19`, `ZC-26`).
 */
export interface ToolTraceStep {
  id: string;
  toolName: string;
  summary: string;
  status: "running" | "completed" | "failed" | "pending_approval";
  approvalId?: string | null;
}

export type MessageContentSegment =
  | { kind: "text"; content: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "tool_trace"; steps: ToolTraceStep[] };

export type MessageMarkdownSection =
  | { kind: "markdown"; content: string }
  | { kind: "tool_trace"; steps: ToolTraceStep[] };

export interface FileLineLinkRef {
  raw: string;
  path: string;
  startLine?: number;
  endLine?: number;
  col?: number;
}

export interface SaveCodeAsPagePayload {
  language: string;
  code: string;
}

const SHELL_LANGUAGES = new Set([
  "bash",
  "sh",
  "zsh",
  "shell",
  "fish",
  "console",
  "powershell",
  "pwsh",
  "cmd",
]);

export function isShellLanguage(lang?: string | null): boolean {
  return SHELL_LANGUAGES.has((lang ?? "").trim().toLowerCase());
}

export function normalizeToolStepStatus(raw?: string | null): ToolTraceStep["status"] {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "failed" || val === "error") return "failed";
  if (val === "pending_approval" || val === "approval" || val === "waiting_approval") {
    return "pending_approval";
  }
  if (val === "running" || val === "in_progress" || val === "pending") return "running";
  return "completed";
}

function parseSingleTraceObject(
  obj: Record<string, unknown>,
  index: number,
): ToolTraceStep | null {
  const toolName = String(obj.tool_name ?? obj.toolName ?? obj.name ?? "tool").trim();
  const summary = String(obj.summary ?? obj.message ?? obj.label ?? toolName).trim();
  if (!summary && !toolName) return null;
  const approvalRaw = obj.approval_id ?? obj.approvalId;
  return {
    id: String(obj.id ?? `step-${index}-${toolName}`),
    toolName: toolName || "tool",
    summary: summary || toolName,
    status: normalizeToolStepStatus(
      approvalRaw && !obj.status ? "pending_approval" : String(obj.status ?? "completed"),
    ),
    approvalId: approvalRaw ? String(approvalRaw) : null,
  };
}

/**
 * Parses a ```tool_trace ... ``` fenced block into structured `ToolTraceStep[]`.
 * Accepts JSON arrays, `{ steps: [...] }`, JSONL lines, or plain sentence lines
 * (optionally prefixed with `[status]` or `[pending_approval:apr-1]`).
 */
export function parseToolTraceBlock(raw: string): ToolTraceStep[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { steps?: unknown }).steps)
        ? ((parsed as { steps: unknown[] }).steps)
        : parsed && typeof parsed === "object"
          ? [parsed]
          : [];
    const steps: ToolTraceStep[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (item && typeof item === "object") {
        const step = parseSingleTraceObject(item as Record<string, unknown>, i);
        if (step) steps.push(step);
      }
    }
    if (steps.length > 0) return steps;
  } catch {
    // fall through to line-by-line parser
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const steps: ToolTraceStep[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const step = parseSingleTraceObject(obj, i);
        if (step) {
          steps.push(step);
          continue;
        }
      } catch {
        // treat as plain line
      }
    }

    const cleaned = line.replace(/^[-*•]\s*/, "");
    let status: ToolTraceStep["status"] = "completed";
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
    if (colonIdx > 0 && colonIdx <= 32 && /^[a-zA-Z0-9_.-]+$/.test(body.slice(0, colonIdx))) {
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

/**
 * Splits a Markdown message into `text`, `code` (fenced code blocks), and `tool_trace` segments.
 */
export function parseMessageSegments(content: string): MessageContentSegment[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/);
  const segments: MessageContentSegment[] = [];
  let textBuf: string[] = [];
  let inFence = false;
  let fenceLang = "";
  let fenceBuf: string[] = [];

  const flushText = () => {
    const joined = textBuf.join("\n").trim();
    if (joined) {
      segments.push({ kind: "text", content: joined });
    }
    textBuf = [];
  };

  const flushFence = () => {
    const body = fenceBuf.join("\n");
    const lang = fenceLang.trim();
    if (lang.toLowerCase() === "tool_trace") {
      const steps = parseToolTraceBlock(body);
      if (steps.length > 0) {
        segments.push({ kind: "tool_trace", steps });
      }
    } else {
      segments.push({ kind: "code", language: lang || "text", code: body });
    }
    fenceBuf = [];
    fenceLang = "";
    inFence = false;
  };

  for (const line of lines) {
    const openMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(line.trim());
    if (!inFence && openMatch) {
      flushText();
      inFence = true;
      fenceLang = openMatch[1] ?? "";
      fenceBuf = [];
    } else if (inFence && line.trim() === "```") {
      flushFence();
    } else if (inFence) {
      fenceBuf.push(line);
    } else {
      textBuf.push(line);
    }
  }

  if (inFence) {
    flushFence();
  } else {
    flushText();
  }

  return segments;
}

/**
 * Splits ONLY ```tool_trace``` fences out of Markdown while keeping all standard Markdown
 * and regular code fences intact for native `<TextView options={{ streaming }} />` rendering.
 */
export function splitToolTraceSections(content: string): MessageMarkdownSection[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/);
  const sections: MessageMarkdownSection[] = [];
  let mdBuf: string[] = [];
  let inTrace = false;
  let inNormalFence = false;
  let traceBuf: string[] = [];

  const flushMd = () => {
    const joined = mdBuf.join("\n").trim();
    if (joined) {
      sections.push({ kind: "markdown", content: joined });
    }
    mdBuf = [];
  };

  const flushTrace = () => {
    const steps = parseToolTraceBlock(traceBuf.join("\n"));
    if (steps.length > 0) {
      sections.push({ kind: "tool_trace", steps });
    }
    traceBuf = [];
    inTrace = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inTrace && !inNormalFence) {
      const openMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(trimmed);
      if (openMatch) {
        if ((openMatch[1] ?? "").toLowerCase() === "tool_trace") {
          flushMd();
          inTrace = true;
          traceBuf = [];
          continue;
        }
        inNormalFence = true;
      }
      mdBuf.push(line);
    } else if (inTrace) {
      if (trimmed === "```") {
        flushTrace();
      } else {
        traceBuf.push(line);
      }
    } else {
      mdBuf.push(line);
      if (trimmed === "```") {
        inNormalFence = false;
      }
    }
  }

  if (inTrace) {
    flushTrace();
  }
  flushMd();
  return sections;
}

export function extractApprovalIdsFromContent(content: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const seg of parseMessageSegments(content)) {
    if (seg.kind !== "tool_trace") continue;
    for (const step of seg.steps) {
      if (step.approvalId && !seen.has(step.approvalId)) {
        seen.add(step.approvalId);
        ids.push(step.approvalId);
      }
    }
  }
  return ids;
}

export function formatQuotedMessage(senderLabel: string, content: string): string {
  const cleaned = content
    .replace(/```tool_trace[\s\S]*?```/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const excerpt = cleaned.length > 90 ? `${cleaned.slice(0, 90)}…` : cleaned;
  return `> ${senderLabel}：${excerpt}\n\n`;
}

/* ── Semantic `path:line` / `#L30-L35` File Link Resolution (ZC-03 / ZC-19) ── */

const FDB_FILE_SCHEME = "fdb-file://";

function hasPathTraversal(p: string): boolean {
  const norm = p.replace(/\\/g, "/");
  return /(^|\/)\.\.(\/|$)/.test(norm) || norm.includes("\0");
}

/**
 * Parses `path:line`, `path:line:col`, `path:start-end`, `path#L30`, `path#L30-L35`,
 * or `fdb-file://path#L30-L35` links. Blocks `../` traversal and external HTTP(S) URLs.
 */
export function parseFileLineLink(raw: string): FileLineLinkRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(https?|mailto|data|javascript):/i.test(trimmed)) return null;

  let body = trimmed;
  if (body.startsWith(FDB_FILE_SCHEME)) {
    body = decodeURIComponent(body.slice(FDB_FILE_SCHEME.length));
  } else if (body.startsWith("file://")) {
    body = decodeURIComponent(body.slice("file://".length));
  }

  let path = body;
  let startLine: number | undefined;
  let endLine: number | undefined;
  let col: number | undefined;

  const hashMatch = /^(.+?)#L(\d+)(?:-L?(\d+))?$/i.exec(body);
  if (hashMatch) {
    path = hashMatch[1];
    startLine = Number(hashMatch[2]);
    if (hashMatch[3]) endLine = Number(hashMatch[3]);
  } else {
    const colonRangeMatch = /^(.+?):(\d+)-(\d+)$/.exec(body);
    if (colonRangeMatch) {
      path = colonRangeMatch[1];
      startLine = Number(colonRangeMatch[2]);
      endLine = Number(colonRangeMatch[3]);
    } else {
      const colonColMatch = /^(.+?):(\d+):(\d+)$/.exec(body);
      if (colonColMatch) {
        path = colonColMatch[1];
        startLine = Number(colonColMatch[2]);
        col = Number(colonColMatch[3]);
      } else {
        const colonLineMatch = /^(.+?):(\d+)$/.exec(body);
        if (colonLineMatch) {
          path = colonLineMatch[1];
          startLine = Number(colonLineMatch[2]);
        }
      }
    }
  }

  path = path.trim();
  if (!path || hasPathTraversal(path)) return null;
  if (!/[a-zA-Z0-9_-]+\.[a-zA-Z0-9]{1,10}$/.test(path)) return null;
  if (startLine !== undefined && (!Number.isFinite(startLine) || startLine < 1)) return null;
  if (endLine !== undefined && (!Number.isFinite(endLine) || endLine < (startLine ?? 1))) {
    endLine = startLine;
  }

  return { raw: trimmed, path, startLine, endLine, col };
}

const BARE_FILE_LINK_RE =
  /(^|[\s(（【「])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+|-\d+)?))(?=[\s),，。；：】」]|$)/g;

/**
 * Converts bare `path:line` and `path#L30-L35` references outside fenced code blocks
 * and existing Markdown links into clickable `fdb-file://` Markdown links.
 */
export function linkifyFileLineRefs(markdown: string): string {
  if (!markdown || (!markdown.includes(":") && !markdown.includes("#L"))) {
    return markdown;
  }
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  const out = lines.map((line) => {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    const parts = line.split(/(`[^`]+`|\[[^\]]+\]\([^)]+\))/g);
    return parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part;
        return part.replace(BARE_FILE_LINK_RE, (full, prefix: string, token: string) => {
          const parsed = parseFileLineLink(token);
          if (!parsed) return full;
          const suffix =
            parsed.startLine !== undefined
              ? parsed.endLine && parsed.endLine !== parsed.startLine
                ? `#L${parsed.startLine}-L${parsed.endLine}`
                : `#L${parsed.startLine}`
              : "";
          return `${prefix}[${token}](${FDB_FILE_SCHEME}${encodeURIComponent(parsed.path)}${suffix})`;
        });
      })
      .join("");
  });
  return out.join("\n");
}
