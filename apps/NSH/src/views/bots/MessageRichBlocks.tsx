/**
 * MessageRichBlocks — Shared rich message presentation components for both
 * `BotsStreamPane` and `ChatStreamPane` (`ZC-02`, `ZC-03`, `ZC-18`, `ZC-26`):
 * - Unified Tone UI Markdown preset (`buildToneMarkdownClasses` / `buildToneMarkdownStyles`)
 * - Native `<TextView options={{ streaming }}>` syntax highlighting (`syntax.*`) for normal
 *   fenced code blocks without streaming flicker; `tool_trace` fences split cleanly and
 *   delegated to `<ToolGroupBlock>` inside native `<Collapsible reveal>`
 * - Upgraded `CodeBlockCard` with fixed-width `<ToneCopyButton />` (0px width jump),
 *   soft-wrap toggle, non-selectable `tabular-nums` line numbers, >40-line non-streaming
 *   auto-collapse to 20 lines, optional `onInsertToTerminal` (NEVER appends `\r`), and `onSaveAsPage`
 * - Hover/Focus-reveal `MessageActionBar` with `tabular-nums` `HH:mm` timestamp, fixed-width
 *   `<ToneCopyButton />`, edit-and-resend, and regenerate callbacks
 * - Live-only motion gated `InlineApprovalCard` and TTFT locked-height 30Hz breathing row
 * - Fully bilingual (`zh-CN` / `en`) via reactive `resolvedLocale()`
 */
import { cleanup, computed, type JSX, reduceMotion, signal, Text, View, type ViewStyle } from "nsh";
import { Button, Collapsible, TextView } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import type { ApprovalItem } from "../../lib/types";
import {
  buildToneMarkdownClasses,
  buildToneMarkdownStyles,
  createRestrainedBreathMotion,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneIcon,
  type ToneIconName,
  ToneTooltip,
} from "../../ui";
import { AGENT_MOTION, createMessageEnterMotion, G2 } from "../agent/motionPresets";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import {
  formatApprovalPresentation,
  toolTraceStepsToUnifiedSteps,
} from "../agent/zcodeChatModel";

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

export type MessageMarkdownChunk =
  | { kind: "markdown"; content: string }
  | { kind: "tool_trace"; steps: ToolTraceStep[] };

export type FdbUriKind = "page" | "table" | "file";

export interface FdbUriRef {
  uri: string;
  kind: FdbUriKind;
  id: string;
}

const CODE_COLLAPSE_THRESHOLD = 40;
const CODE_COLLAPSED_PREVIEW_LINES = 20;

const SHELL_LANGUAGES = new Set([
  "sh",
  "bash",
  "zsh",
  "shell",
  "fish",
  "console",
  "terminal",
  "powershell",
  "pwsh",
  "cmd",
]);

function isEnLocale(): boolean {
  return resolvedLocale() === "en";
}

export function isShellCodeLanguage(language?: string | null): boolean {
  const norm = (language ?? "").trim().toLowerCase();
  return norm.length > 0 && SHELL_LANGUAGES.has(norm);
}

/** Sanitizes shell code before inserting into a PTY terminal — NEVER appends `\r` or `\n`. */
export function sanitizeTerminalInsertText(raw: string): string {
  return raw.replace(/[\r\n]+$/, "");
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

  // 1. Try JSON array / object
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { steps?: unknown }).steps)
        ? (parsed as { steps: unknown[] }).steps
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

  // 2. Line-by-line JSONL or human-readable sentence trace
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
 * Preserved for pure parsers and test suites; rendering uses `splitToolTraceMarkdownChunks`
 * so native `<TextView options={{ streaming }}>` highlights normal code fences directly.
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
 * Splits Markdown ONLY on ```tool_trace ... ``` fences, leaving all regular prose and
 * regular code fences intact so `<TextView options={{ streaming }}>` performs native
 * `syntax.*` highlighting and streaming stabilization (`ZC-03`).
 */
export function splitToolTraceMarkdownChunks(content: string): MessageMarkdownChunk[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/);
  const chunks: MessageMarkdownChunk[] = [];
  let mdBuf: string[] = [];
  let inNormalFence = false;
  let inTraceFence = false;
  let traceBuf: string[] = [];

  const flushMd = () => {
    const joined = mdBuf.join("\n").trim();
    if (joined) {
      chunks.push({ kind: "markdown", content: joined });
    }
    mdBuf = [];
  };

  const flushTrace = () => {
    const steps = parseToolTraceBlock(traceBuf.join("\n"));
    if (steps.length > 0) {
      chunks.push({ kind: "tool_trace", steps });
    }
    traceBuf = [];
    inTraceFence = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (inTraceFence) {
      if (trimmed === "```") {
        flushTrace();
      } else {
        traceBuf.push(line);
      }
      continue;
    }

    if (inNormalFence) {
      mdBuf.push(line);
      if (trimmed === "```") {
        inNormalFence = false;
      }
      continue;
    }

    const openMatch = /^```([^\s`]*)(?:\s+.*)?$/.exec(trimmed);
    if (openMatch && trimmed.startsWith("```")) {
      const lang = (openMatch[1] ?? "").trim().toLowerCase();
      if (lang === "tool_trace") {
        flushMd();
        inTraceFence = true;
        traceBuf = [];
      } else {
        inNormalFence = true;
        mdBuf.push(line);
      }
      continue;
    }

    mdBuf.push(line);
  }

  if (inTraceFence) {
    flushTrace();
  }
  flushMd();

  return chunks;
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

const FDB_URI_PATTERN = /fdb:\/\/(page|table|file)\/([^\s<>"'`()[\]{}，。；：、！？）】》]+)/gi;
const TRAILING_PUNCT_PATTERN = /[.,;:!?'"`]+$/;

export function parseFdbUri(raw: string): FdbUriRef | null {
  const trimmed = raw.trim();
  const match = /^fdb:\/\/(page|table|file)\/([^\s<>"'`()[\]{}，。；：、！？）】》]+)$/i.exec(
    trimmed,
  );
  if (!match) return null;
  const kind = match[1].toLowerCase() as FdbUriKind;
  const id = match[2].replace(TRAILING_PUNCT_PATTERN, "");
  if (!id) return null;
  return {
    uri: `fdb://${kind}/${id}`,
    kind,
    id,
  };
}

/**
 * Extracts unique `fdb://page|table|file/<id>` workspace asset links from message prose
 * (ignoring `tool_trace` fenced blocks and trailing punctuation).
 */
export function extractFdbUriRefs(content: string): FdbUriRef[] {
  if (!content) return [];
  const stripped = content.replace(/```tool_trace[\s\S]*?```/gi, "");
  const refs: FdbUriRef[] = [];
  const seen = new Set<string>();
  FDB_URI_PATTERN.lastIndex = 0;
  let match = FDB_URI_PATTERN.exec(stripped);
  while (match !== null) {
    const kind = match[1].toLowerCase() as FdbUriKind;
    const cleanedId = match[2].replace(TRAILING_PUNCT_PATTERN, "");
    if (cleanedId) {
      const uri = `fdb://${kind}/${cleanedId}`;
      if (!seen.has(uri)) {
        seen.add(uri);
        refs.push({ uri, kind, id: cleanedId });
      }
    }
    match = FDB_URI_PATTERN.exec(stripped);
  }
  return refs;
}

function resolveFdbChipMeta(ref: FdbUriRef): {
  icon: ToneIconName;
  kindLabel: string;
  displayName: string;
} {
  const en = isEnLocale();
  const icon: ToneIconName =
    ref.kind === "page" ? "file-text" : ref.kind === "table" ? "table-2" : "file";
  const kindLabel =
    ref.kind === "page"
      ? en
        ? "Page"
        : "文档"
      : ref.kind === "table"
        ? en
          ? "Table"
          : "数据表"
        : en
          ? "File"
          : "文件";
  let decoded = ref.id;
  try {
    decoded = decodeURIComponent(ref.id);
  } catch {
    decoded = ref.id;
  }
  const parts = decoded.split("/").filter((part) => part.length > 0);
  const displayName = parts.length > 0 ? parts[parts.length - 1] : decoded;
  return { icon, kindLabel, displayName };
}

export function formatQuotedMessage(senderLabel: string, content: string): string {
  const cleaned = content
    .replace(/```tool_trace[\s\S]*?```/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const excerpt = cleaned.length > 90 ? `${cleaned.slice(0, 90)}…` : cleaned;
  return `> ${senderLabel}：${excerpt}\n\n`;
}

/** ZC-02 30Hz restrained streaming caret (`h-3.5`, 0px layout shift on completion). */
export function StreamingCaret(): JSX.Element {
  const breath = createRestrainedBreathMotion({
    duration: 850,
    minOpacity: 0.25,
    maxOpacity: 1,
    autoStart: true,
  });
  cleanup(() => breath.stop());

  return (
    <View
      style={breath.style}
      class="w-1.5 h-3.5 bg-foreground rounded-sm shrink-0"
    />
  );
}

/** ZC-02 locked first-line-height (`min-h-[26px]`) TTFT breathing placeholder. */
export function StreamingTtftPlaceholder(): JSX.Element {
  const breath = createRestrainedBreathMotion({
    duration: 1400,
    minOpacity: 0.35,
    maxOpacity: 0.9,
    autoStart: true,
  });
  cleanup(() => breath.stop());

  return (
    <View class="min-h-[26px] flex-row items-center gap-2">
      <View
        style={{ ...G2, ...breath.style }}
        class="h-4 w-16 rounded-full bg-tint-strong shrink-0"
      />
      <StreamingCaret />
    </View>
  );
}

export interface CodeBlockCardProps {
  language: string;
  code: string;
  meta?: string;
  streaming?: boolean;
  testIDPrefix?: string;
  onInsertToTerminal?: (command: string) => void;
  onSaveAsPage?: (code: string, language: string) => void | Promise<void>;
}

export function CodeBlockCard(props: CodeBlockCardProps): JSX.Element {
  const softWrap = signal(false);
  const showLineNumbers = signal(true);
  const expanded = signal(false);
  const savingPage = signal(false);

  const allLines = computed<string[]>(() => {
    const raw = props.code ?? "";
    if (!raw) return [""];
    return raw.split(/\r?\n/);
  });

  const lineCount = computed<number>(() => allLines().length);

  const shouldCollapse = computed<boolean>(
    () => !props.streaming && lineCount() > CODE_COLLAPSE_THRESHOLD && !expanded(),
  );

  const visibleLines = computed<string[]>(() =>
    shouldCollapse() ? allLines().slice(0, CODE_COLLAPSED_PREVIEW_LINES) : allLines(),
  );

  const visibleCode = computed<string>(() => visibleLines().join("\n"));

  const lineNumbersText = computed<string>(() =>
    visibleLines()
      .map((_, i) => String(i + 1))
      .join("\n"),
  );

  const canInsertTerminal = computed<boolean>(
    () => Boolean(props.onInsertToTerminal) && isShellCodeLanguage(props.language),
  );

  const handleSavePage = async () => {
    if (!props.onSaveAsPage || savingPage()) return;
    savingPage.set(true);
    try {
      await Promise.resolve(props.onSaveAsPage(props.code, props.language || "text"));
    } finally {
      savingPage.set(false);
    }
  };

  const en = () => isEnLocale();

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-card` : undefined}
      style={G2}
      class="w-full rounded-[10px] bg-code-bg border border-border overflow-hidden"
    >
      {/* Code Toolbar */}
      <View class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2 flex-wrap">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-xs font-mono text-ink-tertiary truncate">
            {props.language || "text"}
          </Text>
          <If when={Boolean(props.meta?.trim())}>
            <Text class="text-xs font-mono text-ink-tertiary truncate">
              {props.meta?.trim() ?? ""}
            </Text>
          </If>
          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {en() ? `${lineCount()} lines` : `${lineCount()} 行`}
          </Text>
        </View>

        <View class="flex-row items-center gap-1 shrink-0">
          {/* Line numbers toggle */}
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-linenos` : undefined}
            accessibilityLabel={en() ? "Toggle line numbers" : "切换行号"}
            tooltip={<ToneTooltip label={en() ? "Line numbers" : "行号"} placement="top" />}
            selected={showLineNumbers()}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => showLineNumbers.update((v) => !v)}
            class={`h-7 w-7 rounded-sm items-center justify-center active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
              showLineNumbers() ? "bg-tint-field" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon
              name="hash"
              size={12}
              class={showLineNumbers() ? "tint-foreground" : "tint-ink-tertiary"}
            />
          </Button>

          {/* Soft-wrap toggle */}
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-wrap` : undefined}
            accessibilityLabel={en() ? "Toggle soft wrap" : "切换自动折行"}
            tooltip={<ToneTooltip label={en() ? "Soft wrap" : "自动折行"} placement="top" />}
            selected={softWrap()}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => softWrap.update((v) => !v)}
            class={`h-7 w-7 rounded-sm items-center justify-center active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
              softWrap() ? "bg-tint-field" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon
              name="align-left"
              size={12}
              class={softWrap() ? "tint-foreground" : "tint-ink-tertiary"}
            />
          </Button>

          {/* Optional Insert to Terminal (shell blocks only; NEVER appends \r) */}
          <If when={canInsertTerminal()}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-insert-term` : undefined}
              accessibilityLabel={en() ? "Insert to terminal" : "插入终端"}
              tooltip={
                <ToneTooltip
                  label={en() ? "Insert into terminal (without running)" : "插入终端（不自动执行）"}
                  placement="top"
                />
              }
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() =>
                props.onInsertToTerminal?.(sanitizeTerminalInsertText(props.code))
              }
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ToneIcon name="terminal" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs text-ink-secondary">
                {en() ? "Terminal" : "插入终端"}
              </Text>
            </Button>
          </If>

          {/* Optional Save as Space Page */}
          <If when={Boolean(props.onSaveAsPage)}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-save-page` : undefined}
              accessibilityLabel={en() ? "Save as page" : "存为文档"}
              disabled={savingPage()}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => void handleSavePage()}
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ToneIcon name="file-text" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs text-ink-secondary">
                {en() ? "Save page" : "存为文档"}
              </Text>
            </Button>
          </If>

          {/* Fixed-width Copy button (0px width shift) */}
          <ToneCopyButton
            text={() => props.code}
            label={en() ? "Copy code" : "复制代码"}
            copiedLabel={en() ? "Copied" : "已复制"}
            minWidthClass="min-w-[84px]"
            size="sm"
            variant="ghost"
            testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
          />
        </View>
      </View>

      {/* Highlighted Code Body + Non-Selectable Tabular Line Numbers */}
      <View class="px-3 py-2.5 flex-row items-start">
        <If when={showLineNumbers()}>
          <View
            style={{ pointerEvents: "none" }}
            class="pr-2.5 mr-2.5 border-r border-border/60 items-end shrink-0"
          >
            <Text
              style={{
                fontSize: typographyPrefs().codeFontSize,
                fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
              }}
              class="text-xs font-mono text-ink-tertiary tabular-nums leading-relaxed text-right"
            >
              {lineNumbersText()}
            </Text>
          </View>
        </If>

        <View class="flex-1 min-w-0">
          <TextView
            document={{
              blocks: [
                {
                  type: "codeBlock",
                  language: props.language || "text",
                  code: visibleCode(),
                  wrap: softWrap(),
                },
              ],
            }}
            selectable={true}
            codeBlockLanguageLabel={false}
            codeBlockScrollbar={!softWrap()}
            classes={{
              root: "w-full",
              codeBlock: "border-0 bg-transparent p-0 rounded-none",
              codeBlockCode: "font-mono text-xs leading-relaxed",
            }}
            styles={buildToneMarkdownStyles(typographyPrefs())}
          />
        </View>
      </View>

      {/* >40-line Non-Streaming Auto-Collapse Footer */}
      <If when={!props.streaming && lineCount() > CODE_COLLAPSE_THRESHOLD}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-expand` : undefined}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={() => expanded.update((v) => !v)}
          class="w-full px-3 py-1.5 border-t border-border bg-tint-field/60 hover:bg-tint-field flex-row items-center justify-center gap-1.5"
        >
          <ToneIcon
            name={expanded() ? "chevron-up" : "chevron-down"}
            size={12}
            class="tint-ink-secondary shrink-0"
          />
          <Text class="text-xs font-medium text-ink-secondary tabular-nums">
            {expanded()
              ? en()
                ? "Collapse code"
                : "收起代码"
              : en()
                ? `Expand all ${lineCount()} lines`
                : `展开全部 ${lineCount()} 行`}
          </Text>
        </Button>
      </If>
    </View>
  );
}

function stepDotClass(status: ToolTraceStep["status"]): string {
  if (status === "failed") return "bg-destructive";
  if (status === "running" || status === "pending_approval") return "bg-warning";
  return "bg-added";
}

/**
 * Unified `tool_trace` collapsible delegating to `<ToolGroupBlock>` inside native
 * `<Collapsible reveal>` (ZC-26: retires legacy hand-rolled `ToolTraceCollapsible`).
 */
export function ToolTraceCollapsible(props: {
  steps: ToolTraceStep[];
  defaultExpanded?: boolean;
  testID?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded));

  const aggregateStatus = (): ToolTraceStep["status"] => {
    if (props.steps.some((s) => s.status === "failed")) return "failed";
    if (props.steps.some((s) => s.status === "pending_approval")) return "pending_approval";
    if (props.steps.some((s) => s.status === "running")) return "running";
    return "completed";
  };

  const summaryHeadline = (): string => {
    const steps = props.steps;
    if (steps.length === 0) return "";
    const running = steps.find((s) => s.status === "running");
    if (running) return running.summary;
    const pending = steps.find((s) => s.status === "pending_approval");
    if (pending) return pending.summary;
    const last = steps[steps.length - 1];
    if (isEnLocale()) {
      return `Ran ${steps.length} ${steps.length === 1 ? "tool step" : "tool steps"} · ${last.summary}`;
    }
    return `已执行 ${steps.length} 步工具 · ${last.summary}`;
  };

  return (
    <Collapsible
      testID={props.testID}
      open={expanded()}
      reveal={true}
      revealSpring={{ stiffness: 420, damping: 34 }}
      class="gap-1.5 w-full"
      content={
        <View
          testID={props.testID ? `${props.testID}-list` : undefined}
          class="w-full"
        >
          <ToolGroupBlock
            steps={toolTraceStepsToUnifiedSteps(props.steps)}
            testIDPrefix={props.testID}
          />
        </View>
      }
    >
      <Button
        testID={props.testID ? `${props.testID}-toggle` : undefined}
        accessibilityLabel={summaryHeadline()}
        expanded={expanded()}
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => expanded.update((v) => !v)}
        class="self-start max-w-full px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
      >
        <View class={`w-1.5 h-1.5 rounded-full shrink-0 ${stepDotClass(aggregateStatus())}`} />
        <Text class="text-xs text-ink-secondary truncate tabular-nums">{summaryHeadline()}</Text>
        <ToneIcon
          name="chevron-right"
          size={12}
          style={resolveMotionStyle(AGENT_MOTION.chevron)}
          class={`tint-ink-tertiary shrink-0 ${expanded() ? "rotate-90" : ""}`}
        />
      </Button>
    </Collapsible>
  );
}

export interface MessageActionBarProps {
  content: string;
  /** Optional `HH:mm` timestamp shown in `tabular-nums` (`ZC-18`). */
  timestamp?: string | null;
  /** Reveal bar smoothly on parent `group-hover` / `focus-within` (`ZC-18`). */
  hoverReveal?: boolean;
  onQuote?: () => void;
  onSaveMemory?: () => void;
  onEdit?: () => void;
  onRegenerate?: () => void;
  disabled?: boolean;
  testIDPrefix?: string;
  align?: "start" | "end";
}

export function MessageActionBar(props: MessageActionBarProps): JSX.Element {
  const en = () => isEnLocale();
  const quoteLabel = () => (en() ? "Quote" : "引用回复");
  const editLabel = () => (en() ? "Edit" : "编辑");
  const regenerateLabel = () => (en() ? "Regenerate" : "重新生成");

  const revealClass = () =>
    props.hoverReveal
      ? "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
      : "opacity-100";

  const revealStyle = (): ViewStyle | undefined =>
    props.hoverReveal && !reduceMotion()
      ? ({
          transitionProperty: "opacity",
          transitionDuration: 120,
          transitionTimingFunction: "cubic-bezier(0.25, 0.1, 0.25, 1)",
        } satisfies ViewStyle)
      : undefined;

  return (
    <View
      style={revealStyle()}
      class={`flex-row items-center gap-1 pt-0.5 flex-wrap ${
        props.align === "end" ? "justify-end" : "justify-start"
      } ${revealClass()}`}
    >
      <If when={Boolean(props.timestamp)}>
        <Text class="text-xs text-ink-tertiary tabular-nums px-1 shrink-0">
          {props.timestamp ?? ""}
        </Text>
      </If>

      <ToneCopyButton
        text={() => props.content}
        label={en() ? "Copy" : "复制"}
        copiedLabel={en() ? "Copied" : "已复制"}
        minWidthClass="min-w-[68px]"
        size="sm"
        variant="ghost"
        disabled={Boolean(props.disabled)}
        testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
      />

      <If when={Boolean(props.onQuote)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-quote` : undefined}
          accessibilityLabel={quoteLabel()}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onQuote?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring"
        >
          <Text class="text-xs text-ink-tertiary">{quoteLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onEdit)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-edit` : undefined}
          accessibilityLabel={editLabel()}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onEdit?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ToneIcon name="pencil" size={12} class="tint-ink-tertiary shrink-0" />
          <Text class="text-xs text-ink-tertiary">{editLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onRegenerate)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-regenerate` : undefined}
          accessibilityLabel={regenerateLabel()}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onRegenerate?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ToneIcon name="rotate-ccw" size={12} class="tint-ink-tertiary shrink-0" />
          <Text class="text-xs text-ink-tertiary">{regenerateLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onSaveMemory)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-save-memory` : undefined}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onSaveMemory?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ToneIcon name="brain" size={12} class="tint-ink-tertiary shrink-0" />
          <Text class="text-xs text-ink-tertiary">{t("memory.inline.distillBtn")}</Text>
        </Button>
      </If>
    </View>
  );
}

export function InlineApprovalCard(props: {
  approval: ApprovalItem;
  isLive?: boolean;
  onDecide: (approval: ApprovalItem, decision: "approved" | "rejected") => void | Promise<void>;
  testID?: string;
}): JSX.Element {
  const submitting = signal(false);
  const motion = props.isLive !== false ? createMessageEnterMotion() : null;

  const submit = async (decision: "approved" | "rejected") => {
    submitting.set(true);
    try {
      await Promise.resolve(props.onDecide(props.approval, decision));
    } finally {
      submitting.set(false);
    }
  };

  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  const statusLabel = () => {
    const en = isEnLocale();
    if (props.approval.status === "pending") return en ? "Pending" : "待审批";
    if (props.approval.status === "approved") return en ? "Approved" : "已批准";
    return en ? "Rejected" : "已驳回";
  };

  return (
    <View
      testID={props.testID ?? `inline-approval-${props.approval.id}`}
      style={motion ? { ...G2, ...motion.style } : G2}
      class="w-full rounded-[14px] bg-panel border border-outline p-3 gap-2"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View
            class={`w-2 h-2 rounded-full shrink-0 ${
              props.approval.status === "pending"
                ? "bg-warning"
                : props.approval.status === "approved"
                  ? "bg-added"
                  : "bg-destructive"
            }`}
          />
          <Text class="text-sm font-medium text-foreground truncate">{presentation().title}</Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-xs font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <ToneBadge
          label={statusLabel()}
          tone={props.approval.status === "pending" ? "warning" : "neutral"}
        />
      </View>

      <If when={Boolean(presentation().payloadPreview)}>
        <View style={G2} class="rounded-[8px] bg-code-bg px-3 py-2">
          <Text class="text-xs font-mono text-foreground">{presentation().payloadPreview}</Text>
        </View>
      </If>

      <If when={props.approval.status === "pending"}>
        <View class="flex-row items-center justify-end gap-2 flex-wrap">
          <ToneButton
            variant="ghost"
            size="sm"
            label={isEnLocale() ? "Reject" : "驳回"}
            disabled={submitting()}
            class="shrink-0"
            testID={`approval-reject-${props.approval.id}`}
            onPress={() => void submit("rejected")}
          />
          <ToneButton
            variant="primary"
            size="sm"
            label={isEnLocale() ? "Approve" : "批准"}
            busy={submitting()}
            class="shrink-0"
            testID={`approval-approve-${props.approval.id}`}
            onPress={() => void submit("approved")}
          />
        </View>
      </If>
    </View>
  );
}

export interface MessageRichBodyProps {
  content: string;
  streaming?: boolean;
  isUser?: boolean;
  liveToolSteps?: ToolTraceStep[];
  onOpenFdbUri?: (ref: FdbUriRef) => void;
  onInsertToTerminal?: (command: string) => void;
  onSaveAsPage?: (code: string, language: string) => void | Promise<void>;
  testIDPrefix?: string;
}

export function MessageRichBody(props: MessageRichBodyProps): JSX.Element {
  const chunks = () => splitToolTraceMarkdownChunks(props.content);
  const fdbRefs = () => extractFdbUriRefs(props.content);

  const handleLinkPress = (url: string) => {
    const parsed = parseFdbUri(url);
    if (parsed) {
      props.onOpenFdbUri?.(parsed);
    }
  };

  return (
    <View class="gap-2 w-full">
      <If when={Boolean(props.liveToolSteps && props.liveToolSteps.length > 0)}>
        <ToolTraceCollapsible
          steps={props.liveToolSteps ?? []}
          testID={props.testIDPrefix ? `${props.testIDPrefix}-live-trace` : undefined}
        />
      </If>

      <If
        when={chunks().length > 0}
        else={
          <If when={Boolean(props.streaming)}>
            <StreamingTtftPlaceholder />
          </If>
        }
      >
        <Each of={chunks()} key={(_, idx) => String(idx)}>
          {(chunk, idx) => (
            <If
              when={chunk().kind === "tool_trace"}
              else={
                <If
                  when={!props.isUser}
                  else={
                    <Text
                      style={{ fontWeight: typographyPrefs().uiFontWeight }}
                      class="text-base text-foreground leading-[1.72]"
                    >
                      {(chunk() as { kind: "markdown"; content: string }).content}
                    </Text>
                  }
                >
                  {(() => {
                    let codeBlockOrdinal = 0;
                    return (
                      <TextView
                        markdown={(chunk() as { kind: "markdown"; content: string }).content}
                        options={{ streaming: Boolean(props.streaming) }}
                        selectable={true}
                        codeBlockLanguageLabel={false}
                        classes={buildToneMarkdownClasses()}
                        styles={buildToneMarkdownStyles(typographyPrefs())}
                        onLinkPress={(ev) => handleLinkPress(ev.url)}
                        streamingCaret={
                          props.streaming && idx() === chunks().length - 1 ? (
                            <StreamingCaret />
                          ) : undefined
                        }
                        renderCodeBlock={(block) => {
                          const codeIdx = codeBlockOrdinal;
                          codeBlockOrdinal += 1;
                          return (
                            <CodeBlockCard
                              language={block.language || "text"}
                              code={block.code}
                              meta={block.meta}
                              streaming={Boolean(props.streaming)}
                              onInsertToTerminal={props.onInsertToTerminal}
                              onSaveAsPage={props.onSaveAsPage}
                              testIDPrefix={
                                props.testIDPrefix
                                  ? `${props.testIDPrefix}-code-${idx()}-${codeIdx}`
                                  : undefined
                              }
                            />
                          );
                        }}
                      />
                    );
                  })()}
                </If>
              }
            >
              <ToolTraceCollapsible
                steps={(chunk() as { kind: "tool_trace"; steps: ToolTraceStep[] }).steps}
                testID={props.testIDPrefix ? `${props.testIDPrefix}-trace-${idx()}` : undefined}
              />
            </If>
          )}
        </Each>
      </If>

      <If when={fdbRefs().length > 0}>
        <View
          testID={props.testIDPrefix ? `${props.testIDPrefix}-fdb-refs` : undefined}
          class="flex-row flex-wrap items-center gap-1.5 pt-1"
        >
          <Each of={fdbRefs()} key={(item) => item.uri}>
            {(item, idx) => {
              const meta = () => resolveFdbChipMeta(item());
              return (
                <Button
                  testID={
                    props.testIDPrefix ? `${props.testIDPrefix}-fdb-ref-${idx()}` : undefined
                  }
                  accessibilityLabel={`${meta().kindLabel}: ${meta().displayName}`}
                  style={{ ...G2, ...resolveMotionStyle(AGENT_MOTION.press) }}
                  onPress={() => props.onOpenFdbUri?.(item())}
                  class="px-2.5 py-1 rounded-[10px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 max-w-full"
                >
                  <ToneIcon
                    name={meta().icon}
                    size={13}
                    class="tint-ink-secondary shrink-0"
                  />
                  <Text class="text-xs text-ink-tertiary shrink-0">{meta().kindLabel}</Text>
                  <Text class="text-xs font-medium text-foreground truncate">
                    {meta().displayName}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
