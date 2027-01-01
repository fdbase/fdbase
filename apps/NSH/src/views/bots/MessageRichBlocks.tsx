/**
 * MessageRichBlocks — Shared rich message presentation components for both
 * `BotsStreamPane` and `ChatStreamPane`:
 * - Pure Markdown segmenter (fenced code blocks + `tool_trace` blocks + `fdb://` asset links)
 * - Standalone monospace `CodeBlockCard` with language label + one-click Copy feedback
 * - Restrained single-line collapsible `ToolTraceCollapsible` pill
 * - Minimalist `MessageActionBar` (Copy, Quote, optional Edit / Regenerate, disabled guard)
 * - Width-locked `InlineApprovalCard` wired to `/api/v1/approvals/${id}/decide`
 * - Fully bilingual (`zh-CN` / `en`) via reactive `resolvedLocale()`
 */
import { cleanup, Clipboard, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import type { ApprovalItem } from "../../lib/types";
import { ToneBadge, ToneButton, ToneIcon, type ToneIconName } from "../../ui";
import { AGENT_MOTION, G2 } from "../agent/motionPresets";
import {
  type CollapsedSettledApprovalEntry,
  formatApprovalPayloadWithRedaction,
  formatApprovalPresentation,
  formatSettledOutcomeLabel,
  mapApprovalStatusToOutcome,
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

export type FdbUriKind = "page" | "table" | "file";

export interface FdbUriRef {
  uri: string;
  kind: FdbUriKind;
  id: string;
}

function isEnLocale(): boolean {
  return resolvedLocale() === "en";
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
 * Handles unclosed fences gracefully while streaming.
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

async function copyTextSafe(text: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(text);
      return;
    }
    if (typeof Clipboard.write === "function") {
      await Clipboard.write({ text });
    }
  } catch {
    // keep UI feedback intact in headless test runners without OS clipboard
  }
}

export function CodeBlockCard(props: {
  language: string;
  code: string;
  testIDPrefix?: string;
}): JSX.Element {
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });

  const handleCopy = async () => {
    await copyTextSafe(props.code);
    copied.set(true);
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.set(false);
      copyTimer = null;
    }, 1800);
  };

  const copyLabel = () => {
    const en = isEnLocale();
    return copied() ? (en ? "Copied" : "已复制") : en ? "Copy code" : "复制代码";
  };

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-card` : undefined}
      style={G2}
      class="w-full rounded-[10px] bg-code-bg border border-border overflow-hidden"
    >
      <View class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2">
        <Text class="text-xs font-mono text-ink-tertiary">{props.language || "text"}</Text>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
          accessibilityLabel={copyLabel()}
          style={AGENT_MOTION.press}
          onPress={() => void handleCopy()}
          class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <If when={copied()}>
            <ToneIcon name="check" size={12} class="tint-added" />
          </If>
          <Text class={`text-xs font-medium ${copied() ? "text-added" : "text-ink-secondary"}`}>
            {copyLabel()}
          </Text>
        </Button>
      </View>
      <View class="px-3 py-2.5">
        <Text
          style={{
            fontSize: typographyPrefs().codeFontSize,
            fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
          }}
          class="text-xs font-mono text-foreground leading-relaxed"
        >
          {props.code}
        </Text>
      </View>
    </View>
  );
}

function stepDotClass(status: ToolTraceStep["status"]): string {
  if (status === "failed") return "bg-destructive";
  if (status === "running" || status === "pending_approval") return "bg-warning";
  return "bg-added";
}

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
    <View testID={props.testID} class="gap-1.5 w-full">
      <Button
        testID={props.testID ? `${props.testID}-toggle` : undefined}
        accessibilityLabel={summaryHeadline()}
        style={AGENT_MOTION.hover}
        onPress={() => expanded.update((v) => !v)}
        class="self-start max-w-full px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
      >
        <View class={`w-1.5 h-1.5 rounded-full shrink-0 ${stepDotClass(aggregateStatus())}`} />
        <Text class="text-xs text-ink-secondary truncate tabular-nums">{summaryHeadline()}</Text>
        <ToneIcon
          name={expanded() ? "chevron-down" : "chevron-right"}
          size={12}
          class="tint-ink-tertiary shrink-0"
        />
      </Button>

      <If when={expanded()}>
        <View
          testID={props.testID ? `${props.testID}-list` : undefined}
          style={G2}
          class="rounded-[10px] bg-tint-field px-3 py-2 gap-1.5"
        >
          <Each of={props.steps} key={(s) => s.id}>
            {(step) => (
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2 flex-1 min-w-0">
                  <View
                    class={`w-1.5 h-1.5 rounded-full shrink-0 ${stepDotClass(step().status)}`}
                  />
                  <Text class="text-xs text-foreground truncate flex-1">{step().summary}</Text>
                </View>
                <If when={step().toolName && step().toolName !== "tool"}>
                  <Text class="text-xs font-mono text-ink-tertiary shrink-0">
                    {step().toolName}
                  </Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function MessageActionBar(props: {
  content: string;
  onQuote?: () => void;
  onSaveMemory?: () => void;
  onEdit?: () => void;
  onRegenerate?: () => void;
  disabled?: boolean;
  testIDPrefix?: string;
  align?: "start" | "end";
}): JSX.Element {
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });

  const handleCopy = async () => {
    if (props.disabled) return;
    await copyTextSafe(props.content);
    copied.set(true);
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.set(false);
      copyTimer = null;
    }, 1800);
  };

  const copyLabel = () => {
    const en = isEnLocale();
    return copied() ? (en ? "Copied" : "已复制") : en ? "Copy" : "复制正文";
  };

  const quoteLabel = () => (isEnLocale() ? "Quote" : "引用回复");
  const editLabel = () => (isEnLocale() ? "Edit" : "编辑");
  const regenerateLabel = () => (isEnLocale() ? "Regenerate" : "重新生成");

  return (
    <View
      class={`flex-row items-center gap-1 pt-0.5 ${props.align === "end" ? "justify-end" : "justify-start"}`}
    >
      <Button
        testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
        accessibilityLabel={copyLabel()}
        disabled={Boolean(props.disabled)}
        style={AGENT_MOTION.press}
        onPress={() => void handleCopy()}
        class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
      >
        <If when={copied()}>
          <ToneIcon name="check" size={12} class="tint-added" />
        </If>
        <Text class={`text-xs ${copied() ? "text-added font-medium" : "text-ink-tertiary"}`}>
          {copyLabel()}
        </Text>
      </Button>

      <If when={Boolean(props.onQuote)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-quote` : undefined}
          accessibilityLabel={quoteLabel()}
          disabled={Boolean(props.disabled)}
          style={AGENT_MOTION.press}
          onPress={() => props.onQuote?.()}
          class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97]"
        >
          <Text class="text-xs text-ink-tertiary">{quoteLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onEdit)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-edit` : undefined}
          accessibilityLabel={editLabel()}
          disabled={Boolean(props.disabled)}
          style={AGENT_MOTION.press}
          onPress={() => props.onEdit?.()}
          class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="pencil" size={11} class="tint-ink-tertiary shrink-0" />
          <Text class="text-xs text-ink-tertiary">{editLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onRegenerate)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-regenerate` : undefined}
          accessibilityLabel={regenerateLabel()}
          disabled={Boolean(props.disabled)}
          style={AGENT_MOTION.press}
          onPress={() => props.onRegenerate?.()}
          class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="rotate-ccw" size={11} class="tint-ink-tertiary shrink-0" />
          <Text class="text-xs text-ink-tertiary">{regenerateLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onSaveMemory)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-save-memory` : undefined}
          style={AGENT_MOTION.press}
          onPress={() => props.onSaveMemory?.()}
          class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="brain" size={11} class="tint-ink-tertiary" />
          <Text class="text-[11px] text-ink-tertiary">{t("memory.inline.distillBtn")}</Text>
        </Button>
      </If>
    </View>
  );
}

export function SettledApprovalGroupRow(props: {
  entry: CollapsedSettledApprovalEntry;
}): JSX.Element {
  const expanded = signal(false);

  if (props.entry.kind === "single") {
    const item = props.entry.item;
    const statusLabel = formatSettledOutcomeLabel(item.outcome);
    return (
      <View class="w-full py-1 px-1 flex-row items-center gap-2">
        <Text class="text-xs text-ink-secondary truncate flex-1">{item.title}</Text>
        <If when={Boolean(item.toolCode)}>
          <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
            {item.toolCode ?? ""}
          </Text>
        </If>
        <If when={Boolean(statusLabel)}>
          <Text
            class={`text-[11px] shrink-0 ${
              item.outcome === "failed"
                ? "text-destructive"
                : item.outcome === "denied"
                  ? "text-foreground"
                  : "text-ink-tertiary"
            }`}
          >
            {statusLabel ?? ""}
          </Text>
        </If>
      </View>
    );
  }

  const group = props.entry;
  return (
    <View testID={group.id} class="w-full gap-1">
      <Button
        testID={`${group.id}-toggle`}
        style={AGENT_MOTION.hover}
        onPress={() => expanded.update((v) => !v)}
        class="w-full py-1 px-1 flex-row items-center gap-2 bg-transparent"
      >
        <Text class="text-xs text-ink-secondary truncate flex-1">{group.headline}</Text>
        <If when={Boolean(group.summaryStatusLabel)}>
          <Text
            class={`text-[11px] shrink-0 ${
              group.summaryOutcome === "failed"
                ? "text-destructive"
                : group.summaryOutcome === "denied"
                  ? "text-foreground"
                  : "text-ink-tertiary"
            }`}
          >
            {group.summaryStatusLabel ?? ""}
          </Text>
        </If>
        <ToneIcon
          name={expanded() ? "chevron-down" : "chevron-right"}
          size={12}
          class="tint-ink-tertiary shrink-0"
        />
      </Button>
      <If when={expanded()}>
        <View class="pl-3 gap-1">
          <Each of={group.items} key={(i) => i.id}>
            {(item) => (
              <View class="w-full py-0.5 flex-row items-center gap-2">
                <Text class="text-xs text-ink-secondary truncate flex-1">{item().title}</Text>
                <If when={Boolean(formatSettledOutcomeLabel(item().outcome))}>
                  <Text class="text-[11px] text-ink-tertiary shrink-0">
                    {formatSettledOutcomeLabel(item().outcome) ?? ""}
                  </Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function InlineApprovalCard(props: {
  approval: ApprovalItem;
  onDecide: (approval: ApprovalItem, decision: "approved" | "rejected") => void | Promise<void>;
  testID?: string;
}): JSX.Element {
  const submittingDecision = signal<"approved" | "rejected" | null>(null);

  const submit = async (decision: "approved" | "rejected") => {
    if (submittingDecision() !== null) return;
    submittingDecision.set(decision);
    try {
      await Promise.resolve(props.onDecide(props.approval, decision));
    } finally {
      submittingDecision.set(null);
    }
  };

  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  const redactedPayload = () =>
    formatApprovalPayloadWithRedaction(presentation().payloadPreview);

  if (props.approval.status !== "pending") {
    const outcome = mapApprovalStatusToOutcome(props.approval.status);
    const statusLabel = formatSettledOutcomeLabel(outcome);
    return (
      <View
        testID={props.testID ?? `inline-approval-${props.approval.id}`}
        class="w-full py-1 px-1 flex-row items-center gap-2"
      >
        <Text class="text-xs text-ink-secondary truncate flex-1">{presentation().title}</Text>
        <If when={Boolean(presentation().toolCode)}>
          <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
            {presentation().toolCode ?? ""}
          </Text>
        </If>
        <If when={Boolean(statusLabel)}>
          <Text
            class={`text-[11px] shrink-0 ${
              outcome === "failed"
                ? "text-destructive"
                : outcome === "denied"
                  ? "text-foreground"
                  : "text-ink-tertiary"
            }`}
          >
            {statusLabel ?? ""}
          </Text>
        </If>
      </View>
    );
  }

  const isSubmitting = () => submittingDecision() !== null;

  return (
    <View
      testID={props.testID ?? `inline-approval-${props.approval.id}`}
      style={G2}
      class="w-full rounded-[14px] bg-panel border border-outline p-3 gap-2"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View class="w-2 h-2 rounded-full shrink-0 bg-warning" />
          <Text class="text-sm font-medium text-foreground truncate">{presentation().title}</Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-xs font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <ToneBadge label={isEnLocale() ? "Pending" : "待审批"} tone="warning" />
      </View>

      <If when={Boolean(redactedPayload())}>
        <View style={G2} class="rounded-[8px] bg-code-bg overflow-hidden">
          <Scroll class="max-h-[320px]" contentClass="px-3 py-2">
            <Text class="text-xs font-mono text-foreground">{redactedPayload()?.text ?? ""}</Text>
          </Scroll>
          <If when={(redactedPayload()?.text.length ?? 0) > 320 || Boolean(redactedPayload()?.truncated)}>
            <View class="px-3 py-1 bg-code-bg items-center">
              <Text class="text-[11px] text-ink-tertiary">滚动查看全部</Text>
            </View>
          </If>
        </View>
      </If>

      <View class="flex-row items-center justify-end gap-2">
        <ToneButton
          variant="ghost"
          size="sm"
          label={isEnLocale() ? "Reject" : "驳回"}
          busy={submittingDecision() === "rejected"}
          disabled={isSubmitting()}
          class={`min-w-[60px] ${isSubmitting() && submittingDecision() !== "rejected" ? "opacity-40" : ""}`}
          testID={`approval-reject-${props.approval.id}`}
          onPress={() => void submit("rejected")}
        />
        <ToneButton
          variant="primary"
          size="sm"
          label={isEnLocale() ? "Approve" : "批准"}
          busy={submittingDecision() === "approved"}
          disabled={isSubmitting()}
          class={`min-w-[60px] ${isSubmitting() && submittingDecision() !== "approved" ? "opacity-40" : ""}`}
          testID={`approval-approve-${props.approval.id}`}
          onPress={() => void submit("approved")}
        />
      </View>
    </View>
  );
}

export function MessageRichBody(props: {
  content: string;
  streaming?: boolean;
  isUser?: boolean;
  liveToolSteps?: ToolTraceStep[];
  onOpenFdbUri?: (ref: FdbUriRef) => void;
  testIDPrefix?: string;
}): JSX.Element {
  const segments = () => parseMessageSegments(props.content);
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
        when={segments().length > 0}
        else={
          <If when={Boolean(props.streaming)}>
            <View class="flex-row items-center gap-1.5 py-0.5">
              <Text class="text-sm text-ink-secondary">…</Text>
              <View class="w-1.5 h-3.5 bg-foreground rounded-sm" />
            </View>
          </If>
        }
      >
        <Each of={segments()} key={(_, idx) => String(idx)}>
          {(seg, idx) => (
            <If
              when={seg().kind === "tool_trace"}
              else={
                <If
                  when={seg().kind === "code"}
                  else={
                    <If
                      when={!props.isUser}
                      else={
                        <Text
                          style={{ fontWeight: typographyPrefs().uiFontWeight }}
                          class="text-base text-foreground leading-relaxed"
                        >
                          {(seg() as { kind: "text"; content: string }).content}
                        </Text>
                      }
                    >
                      <TextView
                        markdown={(seg() as { kind: "text"; content: string }).content}
                        selectable={true}
                        codeBlockLanguageLabel={true}
                        onLinkPress={(ev) => handleLinkPress(ev.url)}
                        streamingCaret={
                          props.streaming && idx() === segments().length - 1 ? (
                            <View class="w-1.5 h-3.5 bg-foreground rounded-sm" />
                          ) : undefined
                        }
                        styles={{
                          root: { fontWeight: typographyPrefs().uiFontWeight },
                          heading: { fontWeight: typographyPrefs().headingFontWeight },
                          code: {
                            fontSize: typographyPrefs().codeFontSize,
                            fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                          },
                        }}
                        class="text-base text-foreground"
                      />
                    </If>
                  }
                >
                  <CodeBlockCard
                    language={(seg() as { kind: "code"; language: string; code: string }).language}
                    code={(seg() as { kind: "code"; language: string; code: string }).code}
                    testIDPrefix={
                      props.testIDPrefix ? `${props.testIDPrefix}-code-${idx()}` : undefined
                    }
                  />
                </If>
              }
            >
              <ToolTraceCollapsible
                steps={(seg() as { kind: "tool_trace"; steps: ToolTraceStep[] }).steps}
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
                  style={{ ...G2, ...AGENT_MOTION.press }}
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
