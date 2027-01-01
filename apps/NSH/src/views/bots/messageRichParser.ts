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

export interface HarnessStatusBlockData {
  routingMode: string;
  harness?: string | null;
  computeNodeId?: string | null;
  nodeOnline?: boolean;
  fallbackToCloud?: boolean;
  message: string;
}

export type MessageContentSegment =
  | { kind: "text"; content: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "tool_trace"; steps: ToolTraceStep[] }
  | { kind: "harness_status"; status: HarnessStatusBlockData };

export type MessageMarkdownSection =
  | { kind: "markdown"; content: string }
  | { kind: "tool_trace"; steps: ToolTraceStep[] }
  | { kind: "harness_status"; status: HarnessStatusBlockData };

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
 * Parses a fenced ```` ```harness_status\n{...}\n``` ```` payload into a structured
 * `HarnessStatusBlockData` object so raw JSON never leaks into chat bubbles.
 */
export function parseHarnessStatusBlock(raw: string): HarnessStatusBlockData | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const routingRaw = rec.routing_mode ?? rec.routingMode ?? "cloud_only";
      const routingMode = String(routingRaw).trim() || "cloud_only";
      const harnessRaw = rec.harness;
      const harness =
        typeof harnessRaw === "string" && harnessRaw.trim() ? harnessRaw.trim() : null;
      const nodeRaw = rec.compute_node_id ?? rec.computeNodeId ?? rec.node_slug ?? rec.nodeSlug;
      const computeNodeId =
        typeof nodeRaw === "string" && nodeRaw.trim() ? nodeRaw.trim() : null;
      const nodeOnline =
        typeof rec.node_online === "boolean"
          ? rec.node_online
          : typeof rec.nodeOnline === "boolean"
            ? rec.nodeOnline
            : undefined;
      const fallbackToCloud =
        typeof rec.fallback_to_cloud === "boolean"
          ? rec.fallback_to_cloud
          : typeof rec.fallbackToCloud === "boolean"
            ? rec.fallbackToCloud
            : undefined;
      const msgRaw = rec.message ?? rec.status_message ?? rec.statusMessage ?? rec.reason;
      const message =
        typeof msgRaw === "string" && msgRaw.trim()
          ? msgRaw.trim()
          : routingMode === "fallback_to_cloud"
            ? "本机算力节点离线，已自动回退云端执行。"
            : routingMode === "local_unavailable"
              ? "本机算力节点离线，已暂停执行。"
              : routingMode === "local_ready"
                ? "本机算力节点在线就绪。"
                : "当前运行在云端默认模式。";
      return {
        routingMode,
        harness,
        computeNodeId,
        nodeOnline,
        fallbackToCloud,
        message,
      };
    }
  } catch {
    // Non-JSON or truncated partial JSON during streaming
    if (trimmed.startsWith("{")) return null;
  }

  return {
    routingMode: "info",
    message: trimmed,
  };
}

/**
 * Splits a Markdown message into `text`, `code` (fenced code blocks), `tool_trace`,
 * and `harness_status` segments.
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
    const lowerLang = lang.toLowerCase();
    if (lowerLang === "tool_trace") {
      const steps = parseToolTraceBlock(body);
      if (steps.length > 0) {
        segments.push({ kind: "tool_trace", steps });
      }
    } else if (lowerLang === "harness_status") {
      const status = parseHarnessStatusBlock(body);
      if (status) {
        segments.push({ kind: "harness_status", status });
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
 * Splits ```tool_trace``` and ```harness_status``` fences out of Markdown while keeping all
 * standard Markdown and regular code fences intact for native `<TextView options={{ streaming }} />` rendering.
 */
export function splitToolTraceSections(content: string): MessageMarkdownSection[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/);
  const sections: MessageMarkdownSection[] = [];
  let mdBuf: string[] = [];
  let specialFence: "tool_trace" | "harness_status" | null = null;
  let inNormalFence = false;
  let specialBuf: string[] = [];

  const flushMd = () => {
    const joined = mdBuf.join("\n").trim();
    if (joined) {
      sections.push({ kind: "markdown", content: joined });
    }
    mdBuf = [];
  };

  const flushSpecial = () => {
    const raw = specialBuf.join("\n");
    if (specialFence === "tool_trace") {
      const steps = parseToolTraceBlock(raw);
      if (steps.length > 0) {
        sections.push({ kind: "tool_trace", steps });
      }
    } else if (specialFence === "harness_status") {
      const status = parseHarnessStatusBlock(raw);
      if (status) {
        sections.push({ kind: "harness_status", status });
      }
    }
    specialBuf = [];
    specialFence = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!specialFence && !inNormalFence) {
      const openMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(trimmed);
      if (openMatch) {
        const lower = (openMatch[1] ?? "").toLowerCase();
        if (lower === "tool_trace" || lower === "harness_status") {
          flushMd();
          specialFence = lower;
          specialBuf = [];
          continue;
        }
        inNormalFence = true;
      }
      mdBuf.push(line);
    } else if (specialFence) {
      if (trimmed === "```") {
        flushSpecial();
      } else {
        specialBuf.push(line);
      }
    } else {
      mdBuf.push(line);
      if (trimmed === "```") {
        inNormalFence = false;
      }
    }
  }

  if (specialFence) {
    flushSpecial();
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

/**
 * Removes an immediately-following redundant echoed status line (`> <message>` or `<message>`)
 * that `bot_executor_harness` appends right after a fenced ```` ```harness_status ```` block,
 * so the rendered `HarnessStatusBanner` does not repeat the same notice twice.
 */
export function dedupeEchoedHarnessStatusMarkdown(markdown: string): string {
  if (!markdown || !markdown.includes("```harness_status")) return markdown;
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```harness_status\s*$/i.test(line.trim())) {
      const fenceLines: string[] = [line];
      i += 1;
      const bodyLines: string[] = [];
      let closed = false;
      while (i < lines.length) {
        fenceLines.push(lines[i]);
        if (lines[i].trim() === "```") {
          closed = true;
          i += 1;
          break;
        }
        bodyLines.push(lines[i]);
        i += 1;
      }
      out.push(...fenceLines);
      if (closed) {
        const parsed = parseHarnessStatusBlock(bodyLines.join("\n"));
        if (parsed?.message) {
          let lookahead = i;
          while (lookahead < lines.length && lines[lookahead].trim() === "") {
            lookahead += 1;
          }
          if (lookahead < lines.length) {
            const candidate = lines[lookahead].trim().replace(/^>\s*/, "").trim();
            if (candidate === parsed.message.trim()) {
              i = lookahead + 1;
            }
          }
        }
      }
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join("\n");
}

export function formatQuotedMessage(senderLabel: string, content: string): string {
  const cleaned = content
    .replace(/```tool_trace[\s\S]*?```/g, "")
    .replace(/```harness_status[\s\S]*?```/g, "")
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

const NON_FILE_HOST_TLDS = new Set([
  "com", "net", "org", "io", "dev", "app", "ai", "co", "cn", "edu", "gov", "mil",
  "int", "info", "biz", "me", "tv", "gg", "xyz", "site", "cloud", "local", "localhost",
  "internal", "lan", "corp", "home", "arpa", "uk", "de", "jp", "fr", "au", "ca", "us",
  "eu", "ru", "kr", "sg", "hk", "tw", "in", "br", "nl", "ch", "se", "no", "es", "it", "pl",
]);

function isLikelyHostOrIp(path: string): boolean {
  if (/^v?\d+(?:\.\d+)+$/i.test(path)) return true;
  const extIdx = path.lastIndexOf(".");
  if (extIdx > 0) {
    const ext = path.slice(extIdx + 1).toLowerCase();
    if (/^\d+$/.test(ext)) return true;
    if (!path.includes("/") && NON_FILE_HOST_TLDS.has(ext)) return true;
  }
  return false;
}

  path = path.trim();
  if (!path || hasPathTraversal(path)) return null;
  if (isLikelyHostOrIp(path)) return null;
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
