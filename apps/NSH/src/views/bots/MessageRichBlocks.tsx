/**
 * MessageRichBlocks — Shared rich message presentation core for both
 * `BotsStreamPane` and `ChatStreamPane` (`ZC-02`, `ZC-03`, `ZC-05`, `ZC-14`, `ZC-18`, `ZC-19`, `ZC-26`):
 * - Native `<TextView options={{ streaming }} />` with `TONE_MARKDOWN_CLASSES` + `buildToneMarkdownStyles`
 * - Height-locked 30Hz TTFT breathing slot + 140ms first-token reveal + streaming caret
 * - Upgraded `CodeBlockCard`: language label, width-locked `ToneCopyButton` (0px jump),
 *   soft-wrap toggle, non-selectable `tabular-nums` line numbers, >30-line auto-collapse (settled only),
 *   and Send-to-Terminal / Save-as-Space-Page callbacks
 * - Collapsible `DiffPatchCollapsible` for local compute-node `diff_patch` / `node_run_task` outputs
 * - Semantic `path:line` / `#L30-L35` link detection & `fdb://` workspace asset link chips
 * - Unified `ToolGroupBlock` rendering (with backward-compatible `ToolTraceCollapsible` export)
 * - Unified `InlineApprovalCard` with `1`/`3` shortcuts, optional reject note, L1 HITL badge, live-only entrance motion, and bilingual labels
 * - Hover noise-reduced `MessageActionBar` (copy, quote, edit / edit-resend, regenerate, save-memory, disabled guard, timestamp)
 */
import {
  cleanup,
  Clipboard,
  createMotion,
  effect,
  type JSX,
  keymap,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import {
  Button,
  DiffView,
  type MarkdownExtension,
  TextView,
  type TextViewCodeBlock,
  type TextViewCustomNode,
  type TextViewRange,
} from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs, windowActive } from "../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../lib/typography";
import type { ApprovalItem } from "../../lib/types";
import {
  buildToneMarkdownStyles,
  getToneMarkdownOptions,
  TONE_MARKDOWN_CLASSES,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneIcon,
  type ToneIconName,
  ToneInput,
} from "../../ui";
import {
  AGENT_MOTION,
  createFirstTokenRevealMotion,
  createMessageEnterMotion,
  createTtftBreathSpec,
  G2,
  resolveMotionStyle,
} from "../agent/motionPresets";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import {
  type CollapsedSettledApprovalEntry,
  formatApprovalPayloadWithRedaction,
  formatApprovalPresentation,
  formatSettledOutcomeLabel,
  toolTraceStepsToUnifiedSteps,
} from "../agent/zcodeChatModel";
import { ChatInlineChartCard, parseChatChartSpec } from "./ChatInlineChartCard";
import {
  dedupeEchoedHarnessStatusMarkdown,
  extractApprovalIdsFromContent,
  type FileLineLinkRef,
  formatQuotedMessage,
  type HarnessStatusBlockData,
  isShellLanguage,
  linkifyFileLineRefs,
  type MessageMarkdownSection,
  normalizeToolStepStatus,
  parseFileLineLink,
  parseHarnessStatusBlock,
  parseMessageSegments as parseBaseMessageSegments,
  parseToolTraceBlock,
  type SaveCodeAsPagePayload,
  splitToolTraceSections,
  type ToolTraceStep,
} from "./messageRichParser";

export {
  extractApprovalIdsFromContent,
  type FileLineLinkRef,
  formatQuotedMessage,
  type HarnessStatusBlockData,
  isShellLanguage,
  linkifyFileLineRefs,
  type MessageMarkdownSection,
  normalizeToolStepStatus,
  parseFileLineLink,
  parseHarnessStatusBlock,
  parseToolTraceBlock,
  type SaveCodeAsPagePayload,
  splitToolTraceSections,
  type ToolTraceStep,
};

export interface NodeDiffPatchItem {
  path: string;
  diff: string;
  language?: string | null;
  worktreeId?: string | null;
  added: number;
  deleted: number;
}

export type MessageContentSegment =
  | { kind: "text"; content: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "tool_trace"; steps: ToolTraceStep[] }
  | { kind: "harness_status"; status: HarnessStatusBlockData }
  | {
      kind: "diff_patch";
      patches: NodeDiffPatchItem[];
      nodeSlug?: string | null;
      harness?: string | null;
      summary?: string | null;
    };

type RichBodySection =
  | { kind: "markdown"; content: string }
  | { kind: "tool_trace"; steps: ToolTraceStep[] }
  | { kind: "harness_status"; status: HarnessStatusBlockData }
  | {
      kind: "diff_patch";
      patches: NodeDiffPatchItem[];
      nodeSlug?: string | null;
      harness?: string | null;
      summary?: string | null;
    };

export type FdbUriKind = "page" | "table" | "file";

export interface FdbUriRef {
  uri: string;
  kind: FdbUriKind;
  id: string;
}

const CODE_COLLAPSE_THRESHOLD_LINES = 30;
const CODE_COLLAPSED_PREVIEW_LINES = 20;

const FDB_URI_PATTERN = /fdb:\/\/(page|table|file)\/([^\s<>"'`()[\]{}，。；：、！？）】》]+)/gi;
const TRAILING_PUNCT_PATTERN = /[.,;:!?'"`]+$/;

function isEnLocale(): boolean {
  return resolvedLocale() === "en";
}

async function copyTextSafe(value: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(value);
      return;
    }
    const fallback = (
      Clipboard as unknown as { write?: (item: { text: string }) => Promise<void> }
    ).write;
    if (typeof fallback === "function") {
      await fallback({ text: value });
    }
  } catch {
    // Keep visual feedback intact in headless test runners without OS clipboard.
  }
}

const DIFF_PATCH_LANGS = new Set(["diff_patch", "node_run_task", "diff", "patch"]);

export function countDiffPatchStats(diff: string): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) deleted += 1;
  }
  return { added, deleted };
}

export function parseDiffPatchBlock(
  raw: string,
  lang = "diff",
): {
  patches: NodeDiffPatchItem[];
  nodeSlug?: string | null;
  harness?: string | null;
  summary?: string | null;
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    lang === "diff_patch" ||
    lang === "node_run_task"
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        const rec = Array.isArray(parsed) ? null : (parsed as Record<string, unknown>);
        const rawList = Array.isArray(parsed)
          ? parsed
          : Array.isArray(rec?.diff_patches)
            ? (rec.diff_patches as unknown[])
            : Array.isArray(rec?.patches)
              ? (rec.patches as unknown[])
              : rec &&
                  (typeof rec.diff === "string" ||
                    typeof rec.patch === "string" ||
                    typeof rec.unified_diff === "string")
                ? [rec]
                : [];
        const patches: NodeDiffPatchItem[] = [];
        for (const item of rawList) {
          if (!item || typeof item !== "object") continue;
          const obj = item as Record<string, unknown>;
          const diff =
            typeof obj.diff === "string"
              ? obj.diff
              : typeof obj.patch === "string"
                ? obj.patch
                : typeof obj.unified_diff === "string"
                  ? obj.unified_diff
                  : "";
          if (!diff.trim()) continue;
          const rawPath = obj.path ?? obj.file_path ?? obj.file;
          const path =
            typeof rawPath === "string" && rawPath.trim()
              ? rawPath.trim()
              : "patch.diff";
          const stats = countDiffPatchStats(diff);
          patches.push({
            path,
            diff,
            language: typeof obj.language === "string" ? obj.language : null,
            worktreeId: typeof obj.worktree_id === "string" ? obj.worktree_id : null,
            added: stats.added,
            deleted: stats.deleted,
          });
        }
        if (patches.length > 0) {
          return {
            patches,
            nodeSlug:
              typeof rec?.node_slug === "string"
                ? rec.node_slug
                : typeof rec?.compute_node_id === "string"
                  ? rec.compute_node_id
                  : null,
            harness: typeof rec?.harness === "string" ? rec.harness : null,
            summary: typeof rec?.summary === "string" ? rec.summary : null,
          };
        }
      }
    } catch {
      // fall through to unified diff parser
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const hasDiffMarkers = lines.some(
    (l) =>
      l.startsWith("diff --git ") ||
      l.startsWith("@@ ") ||
      l.startsWith("+++ ") ||
      l.startsWith("--- "),
  );
  if (!hasDiffMarkers) return null;

  // Support multi-file raw unified diffs split on `diff --git`
  const chunks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.startsWith("diff --git ") && current.length > 0) {
      chunks.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) chunks.push(current);

  const patches: NodeDiffPatchItem[] = [];
  for (const chunkLines of chunks) {
    const chunkText = chunkLines.join("\n").trim();
    if (!chunkText) continue;
    let path = "workspace.patch";
    for (const line of chunkLines) {
      const gitMatch = /^diff --git a\/.+ b\/(.+)$/.exec(line);
      if (gitMatch?.[1]) {
        path = gitMatch[1].trim();
        break;
      }
      const plusMatch = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
      if (plusMatch?.[1] && plusMatch[1].trim() !== "/dev/null") {
        path = plusMatch[1].trim();
        break;
      }
    }
    const stats = countDiffPatchStats(chunkText);
    patches.push({
      path,
      diff: chunkText,
      added: stats.added,
      deleted: stats.deleted,
    });
  }

  return patches.length > 0 ? { patches } : null;
}

/**
 * Splits a Markdown message into `text`, `code`, `tool_trace`, and `diff_patch` segments.
 * Extends the shared base segmenter with local compute-node `diff_patch` detection.
 */
export function parseMessageSegments(content: string): MessageContentSegment[] {
  return parseBaseMessageSegments(content).map((seg): MessageContentSegment => {
    if (seg.kind !== "code") return seg;
    const lowerLang = seg.language.trim().toLowerCase();
    if (!DIFF_PATCH_LANGS.has(lowerLang)) return seg;
    const parsed = parseDiffPatchBlock(seg.code, lowerLang);
    if (parsed && parsed.patches.length > 0) {
      return {
        kind: "diff_patch",
        patches: parsed.patches,
        nodeSlug: parsed.nodeSlug,
        harness: parsed.harness,
        summary: parsed.summary,
      };
    }
    return seg;
  });
}

function splitRichSections(content: string): RichBodySection[] {
  if (!content) return [];
  const base = splitToolTraceSections(content);
  const out: RichBodySection[] = [];
  for (const sec of base) {
    if (sec.kind === "tool_trace" || sec.kind === "harness_status") {
      out.push(sec);
      continue;
    }
    const lines = sec.content.split(/\r?\n/);
    let mdBuf: string[] = [];
    let inFence = false;
    let fenceLang = "";
    let fenceBuf: string[] = [];
    let fenceHeader = "";

    const flushMd = () => {
      const joined = mdBuf.join("\n").trim();
      if (joined) out.push({ kind: "markdown", content: joined });
      mdBuf = [];
    };

    const flushFence = (closed: boolean) => {
      const lowerLang = fenceLang.trim().toLowerCase();
      if (DIFF_PATCH_LANGS.has(lowerLang)) {
        const parsed = parseDiffPatchBlock(fenceBuf.join("\n"), lowerLang);
        if (parsed && parsed.patches.length > 0) {
          flushMd();
          out.push({
            kind: "diff_patch",
            patches: parsed.patches,
            nodeSlug: parsed.nodeSlug,
            harness: parsed.harness,
            summary: parsed.summary,
          });
          fenceBuf = [];
          fenceLang = "";
          fenceHeader = "";
          inFence = false;
          return;
        }
      }
      mdBuf.push(fenceHeader, ...fenceBuf);
      if (closed) mdBuf.push("```");
      fenceBuf = [];
      fenceLang = "";
      fenceHeader = "";
      inFence = false;
    };

    for (const line of lines) {
      const openMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(line.trim());
      if (!inFence && openMatch) {
        inFence = true;
        fenceLang = openMatch[1] ?? "";
        fenceHeader = line;
        fenceBuf = [];
      } else if (inFence && line.trim() === "```") {
        flushFence(true);
      } else if (inFence) {
        fenceBuf.push(line);
      } else {
        mdBuf.push(line);
      }
    }
    if (inFence) {
      flushFence(false);
    }
    flushMd();
  }
  return out;
}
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

/* ── Height-Locked TTFT Breathing Slot & Animated Streaming Caret ───────── */

function StreamingCaret(): JSX.Element {
  const pulse = createMotion();

  effect(() => {
    if (windowActive() && !reduceMotion()) {
      void pulse.play({
        keyframes: { opacity: [0.3, 1, 0.3] },
        duration: 1000,
        iterations: Number.POSITIVE_INFINITY,
      });
    } else {
      pulse.stop();
    }
  });

  return <View style={pulse.style} class="ml-0.5 w-1.5 h-3.5 bg-foreground rounded-xs" />;
}

function TtftBreathingSlot(): JSX.Element {
  const breath = createMotion();

  effect(() => {
    if (windowActive() && !reduceMotion()) {
      void breath.play(createTtftBreathSpec(1400));
    } else {
      breath.stop();
    }
  });

  return (
    <View
      testID="bots-ttft-breathing"
      class="min-h-[26px] flex-row items-center gap-2 py-0.5"
    >
      <View style={breath.style} class="h-4 w-4 rounded-full bg-tint-strong shrink-0" />
      <StreamingCaret />
    </View>
  );
}

/* ── ZC-03: Upgraded CodeBlockCard with Native GPUI Syntax Highlight ──── */

export interface CodeBlockCardProps {
  language: string;
  code: string;
  streaming?: boolean;
  testIDPrefix?: string;
  onSendToTerminal?: (code: string) => void;
  onSaveAsPage?: (payload: SaveCodeAsPagePayload) => void;
}

export function CodeBlockCard(props: CodeBlockCardProps): JSX.Element {
  const wrapped = signal(false);
  const showLineNumbers = signal(false);

  const lines = () => props.code.split(/\r?\n/);
  const totalLines = () => lines().length;
  const isCollapsible = () => !props.streaming && totalLines() > CODE_COLLAPSE_THRESHOLD_LINES;

  const expandedOverride = signal<boolean | null>(null);
  const isCollapsed = () => {
    if (!isCollapsible()) return false;
    const override = expandedOverride();
    return override === null ? true : !override;
  };

  const displayedCode = () => {
    if (!isCollapsed()) return props.code;
    return lines().slice(0, CODE_COLLAPSED_PREVIEW_LINES).join("\n");
  };

  const displayedLineNumbers = () => {
    const count = isCollapsed() ? CODE_COLLAPSED_PREVIEW_LINES : totalLines();
    const nums: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      nums.push(String(i));
    }
    return nums.join("\n");
  };

  const codeBlockDoc = () => ({
    blocks: [
      {
        type: "codeBlock" as const,
        language: props.language || "text",
        code: displayedCode(),
        wrap: wrapped(),
      },
    ],
  });

  const monoStyle = () => ({
    fontSize: typographyPrefs().codeFontSize,
    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
  });

  const copyLabel = () => (isEnLocale() ? "Copy code" : t("agent.code.copy"));

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-card` : undefined}
      style={G2}
      class="w-full rounded-md bg-code-bg border border-border overflow-hidden"
    >
      <View class="px-3 py-1.5 border-b border-border flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-xs font-mono text-ink-tertiary">
            {props.language || "text"}
          </Text>
          <If when={totalLines() > 1}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {isEnLocale() ? `${totalLines()} lines` : `${totalLines()} 行`}
            </Text>
          </If>
        </View>

        <View class="flex-row flex-wrap items-center justify-end gap-1 shrink-0">
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-wrap` : undefined}
            accessibilityLabel={t("agent.code.wrap")}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => wrapped.update((v) => !v)}
            class={`h-7 px-2 rounded-sm flex-row items-center gap-1 active:scale-[0.97] ${
              wrapped() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text
              class={`text-xs font-medium ${wrapped() ? "text-foreground" : "text-ink-secondary"}`}
            >
              {t("agent.code.wrap")}
            </Text>
          </Button>

          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-lines` : undefined}
            accessibilityLabel={t("agent.code.lineNumbers")}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => showLineNumbers.update((v) => !v)}
            class={`h-7 px-2 rounded-sm flex-row items-center gap-1 active:scale-[0.97] ${
              showLineNumbers() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                showLineNumbers() ? "text-foreground" : "text-ink-secondary"
              }`}
            >
              {t("agent.code.lineNumbers")}
            </Text>
          </Button>

          <If when={isCollapsible()}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-collapse` : undefined}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => expandedOverride.set(isCollapsed())}
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
            >
              <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                {isCollapsed()
                  ? `${t("agent.code.expand")} (${totalLines()})`
                  : t("agent.code.collapse")}
              </Text>
            </Button>
          </If>

          <If when={Boolean(props.onSendToTerminal && isShellLanguage(props.language))}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-terminal` : undefined}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onSendToTerminal?.(props.code)}
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
            >
              <ToneIcon name="terminal" size={12} class="tint-ink-secondary" />
              <Text class="text-xs font-medium text-ink-secondary">
                {t("agent.code.sendToTerminal")}
              </Text>
            </Button>
          </If>

          <If when={Boolean(props.onSaveAsPage)}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-save-page` : undefined}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() =>
                props.onSaveAsPage?.({
                  language: props.language || "text",
                  code: props.code,
                })
              }
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
            >
              <ToneIcon name="file-text" size={12} class="tint-ink-secondary" />
              <Text class="text-xs font-medium text-ink-secondary">
                {t("agent.code.saveAsPage")}
              </Text>
            </Button>
          </If>

          <ToneCopyButton
            text={() => props.code}
            label={copyLabel()}
            copiedLabel={t("agent.code.copied")}
            size="sm"
            testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
          />
        </View>
      </View>

      <View class="flex-row items-start">
        <If when={showLineNumbers()}>
          <View
            testID={props.testIDPrefix ? `${props.testIDPrefix}-gutter` : undefined}
            class="pl-3 pr-2 py-2.5 border-r border-border bg-surface/50 select-none shrink-0"
          >
            <Text
              style={monoStyle()}
              class="text-xs font-mono text-ink-tertiary leading-relaxed text-right tabular-nums select-none"
            >
              {displayedLineNumbers()}
            </Text>
          </View>
        </If>

        <View class="flex-1 min-w-0 px-3 py-2">
          <TextView
            document={codeBlockDoc()}
            selectable={true}
            codeBlockLanguageLabel={false}
            codeBlockScrollbar={!wrapped()}
            classes={{
              root: "text-sm text-foreground",
              codeBlock: "bg-transparent border-0 p-0",
              codeBlockCode: "font-mono text-sm leading-relaxed text-foreground",
            }}
            styles={buildToneMarkdownStyles(typographyPrefs())}
            class="w-full"
          />
        </View>
      </View>

      <If when={isCollapsed()}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-expand-footer` : undefined}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => expandedOverride.set(true)}
          class="w-full py-1.5 border-t border-border bg-surface/60 hover:bg-tint-field items-center justify-center"
        >
          <Text class="text-xs font-medium text-ink-secondary tabular-nums">
            {isEnLocale()
              ? `${t("agent.code.expand")} (${totalLines()} lines)`
              : `${t("agent.code.expand")}（共 ${totalLines()} 行）`}
          </Text>
        </Button>
      </If>
    </View>
  );
}

/* ── Legacy-Compatible ToolTraceCollapsible (delegates style to Tone UI) ─ */

function stepDotClass(status: ToolTraceStep["status"]): string {
  if (status === "running") return "bg-ink-secondary";
  if (status === "pending_approval") return "bg-warning";
  if (status === "failed") return "bg-destructive";
  return "bg-added";
}

export function ToolTraceCollapsible(props: {
  steps: ToolTraceStep[];
  defaultExpanded?: boolean;
  testID?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded));

  const aggregateStatus = (): ToolTraceStep["status"] => {
    const steps = props.steps;
    if (steps.some((s) => s.status === "failed")) return "failed";
    if (steps.some((s) => s.status === "pending_approval")) return "pending_approval";
    if (steps.some((s) => s.status === "running")) return "running";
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
        style={resolveMotionStyle(AGENT_MOTION.hover)}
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
          class="rounded-md bg-tint-group px-3 py-2 gap-1.5"
        >
          <Each of={props.steps} key={(s, idx) => `${s.toolName}-${idx}`}>
            {(step) => (
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <View class={`w-1.5 h-1.5 rounded-full shrink-0 ${stepDotClass(step().status)}`} />
                  <Text class="text-xs text-foreground truncate flex-1">{step().summary}</Text>
                </View>
                <If when={Boolean(step().toolName && step().toolName !== "tool")}>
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

/* ── ZC-18 + M6: Hover Noise-Reduced MessageActionBar ─────────────────── */

export interface MessageActionBarProps {
  content: string;
  timestamp?: string;
  hoverReveal?: boolean;
  disabled?: boolean;
  onQuote?: () => void;
  onSaveMemory?: () => void;
  onEdit?: () => void;
  onEditResend?: () => void;
  onRegenerate?: () => void;
  testIDPrefix?: string;
  align?: "start" | "end";
}

export function MessageActionBar(props: MessageActionBarProps): JSX.Element {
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

  const revealClass = () =>
    props.hoverReveal
      ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
      : "";

  const copyLabel = () => {
    const en = isEnLocale();
    return copied() ? (en ? "Copied" : "已复制") : en ? "Copy" : t("agent.msg.copy");
  };

  const widthLockCopyLabel = () => {
    const a = isEnLocale() ? "Copy" : t("agent.msg.copy");
    const b = isEnLocale() ? "Copied" : "已复制";
    return b.length > a.length ? b : a;
  };

  const quoteLabel = () => (isEnLocale() ? "Quote" : "引用回复");
  const editLabel = () => (isEnLocale() ? "Edit" : "编辑");
  const regenerateLabel = () => (isEnLocale() ? "Regenerate" : t("agent.msg.regenerate"));

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-actions` : undefined}
      class={`flex-row flex-wrap items-center gap-1 pt-0.5 ${
        props.align === "end" ? "justify-end" : "justify-start"
      } ${revealClass()}`}
    >
      <If when={Boolean(props.timestamp)}>
        <Text class="text-xs text-ink-tertiary tabular-nums px-1">
          {props.timestamp ?? ""}
        </Text>
      </If>

      <Button
        testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
        accessibilityLabel={copyLabel()}
        disabled={Boolean(props.disabled)}
        style={resolveMotionStyle(AGENT_MOTION.press)}
        onPress={() => void handleCopy()}
        class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 shrink-0"
      >
        <ToneIcon
          name={copied() ? "check" : "copy"}
          size={12}
          class={copied() ? "tint-added shrink-0" : "tint-ink-secondary shrink-0"}
        />
        <View class="relative items-center justify-center">
          <Text class="text-xs font-medium opacity-0 select-none">{widthLockCopyLabel()}</Text>
          <View class="absolute inset-0 items-center justify-center">
            <Text
              class={`text-xs font-medium truncate ${copied() ? "text-added" : "text-ink-secondary"}`}
            >
              {copyLabel()}
            </Text>
          </View>
        </View>
      </Button>

      <If when={Boolean(props.onQuote)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-quote` : undefined}
          accessibilityLabel={quoteLabel()}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onQuote?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <Text class="text-xs text-ink-secondary">{quoteLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onEdit)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-edit` : undefined}
          accessibilityLabel={editLabel()}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onEdit?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="pencil" size={12} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs text-ink-secondary">{editLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onEditResend)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-edit-resend` : undefined}
          accessibilityLabel={t("agent.msg.editResend")}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onEditResend?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="pencil" size={12} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs text-ink-secondary">{t("agent.msg.editResend")}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onRegenerate)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-regenerate` : undefined}
          accessibilityLabel={regenerateLabel()}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onRegenerate?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs text-ink-secondary">{regenerateLabel()}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onSaveMemory)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-save-memory` : undefined}
          accessibilityLabel={t("memory.inline.distillBtn")}
          disabled={Boolean(props.disabled)}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onSaveMemory?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="brain" size={12} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs text-ink-secondary">{t("memory.inline.distillBtn")}</Text>
        </Button>
      </If>


    </View>
  );
}

export function SettledApprovalGroupRow(props: {
  entry: CollapsedSettledApprovalEntry;
}): JSX.Element {
  const expanded = signal(false);
  const singleItem = () => (props.entry.kind === "single" ? props.entry.item : null);
  const groupEntry = () => (props.entry.kind === "group" ? props.entry : null);

  return (
    <If
      when={props.entry.kind === "single"}
      else={
        <View testID={groupEntry()?.id} class="w-full gap-1">
          <Button
            testID={`${groupEntry()?.id ?? "settled-group"}-toggle`}
            style={resolveMotionStyle(AGENT_MOTION.hover)}
            onPress={() => expanded.update((v) => !v)}
            class="w-full py-1 px-1 flex-row items-center gap-2 bg-transparent"
          >
            <Text class="text-xs text-ink-secondary truncate flex-1">
              {groupEntry()?.headline ?? ""}
            </Text>
            <If when={Boolean(groupEntry()?.summaryStatusLabel)}>
              <Text
                class={`text-xs shrink-0 ${
                  groupEntry()?.summaryOutcome === "failed"
                    ? "text-destructive"
                    : groupEntry()?.summaryOutcome === "denied"
                      ? "text-foreground"
                      : "text-ink-tertiary"
                }`}
              >
                {groupEntry()?.summaryStatusLabel ?? ""}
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
              <Each of={groupEntry()?.items ?? []} key={(i) => i.id}>
                {(item) => (
                  <View class="w-full py-0.5 flex-row items-center gap-2">
                    <Text class="text-xs text-ink-secondary truncate flex-1">
                      {item().title}
                    </Text>
                    <If when={Boolean(formatSettledOutcomeLabel(item().outcome))}>
                      <Text class="text-xs text-ink-tertiary shrink-0">
                        {formatSettledOutcomeLabel(item().outcome) ?? ""}
                      </Text>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      }
    >
      <View class="w-full py-1 px-1 flex-row items-center gap-2">
        <Text class="text-xs text-ink-secondary truncate flex-1">
          {singleItem()?.title ?? ""}
        </Text>
        <If when={Boolean(singleItem()?.toolCode)}>
          <Text class="text-xs font-mono text-ink-tertiary shrink-0">
            {singleItem()?.toolCode ?? ""}
          </Text>
        </If>
        <If when={Boolean(singleItem() && formatSettledOutcomeLabel(singleItem()!.outcome))}>
          <Text
            class={`text-xs shrink-0 ${
              singleItem()?.outcome === "failed"
                ? "text-destructive"
                : singleItem()?.outcome === "denied"
                  ? "text-foreground"
                  : "text-ink-tertiary"
            }`}
          >
            {singleItem() ? (formatSettledOutcomeLabel(singleItem()!.outcome) ?? "") : ""}
          </Text>
        </If>
      </View>
    </If>
  );
}

/* ── ZC-05: Unified Approval Card (keyboard 1/3, note, redaction, bilingual) ─ */

export function InlineApprovalCard(props: {
  approval: ApprovalItem;
  isLive?: boolean;
  enableShortcuts?: boolean;
  onDecide: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => void | Promise<void>;
  testID?: string;
}): JSX.Element {
  const submittingDecision = signal<"approved" | "rejected" | null>(null);
  const denyNoteOpen = signal(false);
  const denyNote = signal("");
  const motion = createMessageEnterMotion(Boolean(props.isLive));

  const isPending = () => props.approval.status === "pending";
  const isSubmitting = () => submittingDecision() !== null;

  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  const redactedPayload = () =>
    formatApprovalPayloadWithRedaction(presentation().payloadPreview);

  const isLocalNodeDispatch = () => {
    const tool = String(props.approval.tool_name ?? "").toLowerCase();
    const actionKind = String(
      (props.approval as { action_kind?: string }).action_kind ?? "",
    ).toLowerCase();
    return tool.includes("node_run_task") || actionKind.includes("node_run_task");
  };

  const handleDecision = async (decision: "approved" | "rejected", note?: string) => {
    if (!isPending() || isSubmitting()) return;
    submittingDecision.set(decision);
    try {
      const cleanNote = note?.trim() ? note.trim() : undefined;
      await Promise.resolve(props.onDecide(props.approval, decision, cleanNote));
      denyNoteOpen.set(false);
      denyNote.set("");
    } finally {
      submittingDecision.set(null);
    }
  };

  effect(() => {
    if (!isPending() || isSubmitting() || props.enableShortcuts === false) {
      return undefined;
    }
    const unbind = keymap.bind(
      {
        "1": () => {
          void handleDecision("approved");
        },
        "3": () => {
          void handleDecision("rejected", denyNoteOpen() ? denyNote() : undefined);
        },
      },
      { when: "notEditing" },
    );
    return () => {
      unbind();
    };
  });

  const dotClass = () => {
    if (props.approval.status === "approved") return "bg-added";
    if (props.approval.status === "rejected") return "bg-destructive";
    if (props.approval.risk_level === "high") return "bg-destructive";
    return "bg-warning";
  };

  const statusLabel = () => {
    const en = isEnLocale();
    if (props.approval.status === "pending") return en ? "Pending" : "待审批";
    if (props.approval.status === "approved") return en ? "Approved" : "已批准";
    return en ? "Rejected" : "已驳回";
  };

  const badgeTone = (): "warning" | "neutral" | "danger" => {
    if (isPending()) {
      return props.approval.risk_level === "high" ? "danger" : "warning";
    }
    return "neutral";
  };

  return (
    <View
      testID={props.testID ?? `inline-approval-${props.approval.id}`}
      style={{ ...G2, ...motion.style }}
      class="w-full rounded-lg bg-panel border border-outline p-3.5 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View class={`w-2 h-2 rounded-full shrink-0 ${dotClass()}`} />
          <Text class="text-sm font-medium text-foreground truncate">{presentation().title}</Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-xs font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={isLocalNodeDispatch()}>
            <View testID={`inline-approval-hitl-gate-${props.approval.id}`}>
              <ToneBadge label="L1 HITL 本机门禁" tone="accent" />
            </View>
          </If>
          <ToneBadge label={statusLabel()} tone={badgeTone()} />
        </View>
      </View>

      <If when={Boolean(redactedPayload())}>
        <View style={G2} class="rounded-md bg-code-bg overflow-hidden">
          <Scroll class="max-h-[320px]" contentClass="px-3 py-2">
            <Text class="text-xs font-mono text-foreground">{redactedPayload()?.text ?? ""}</Text>
          </Scroll>
          <If when={(redactedPayload()?.text.length ?? 0) > 320 || Boolean(redactedPayload()?.truncated)}>
            <View class="px-3 py-1 bg-code-bg items-center">
              <Text class="text-xs text-ink-tertiary">滚动查看全部</Text>
            </View>
          </If>
        </View>
      </If>

      <If when={isPending() && denyNoteOpen()}>
        <View class="gap-1.5">
          <ToneInput
            value={denyNote()}
            autoFocus={true}
            placeholder={t("agent.perm.denyReasonPlaceholder")}
            accessibilityLabel={t("agent.perm.denyWithReason")}
            testID={`hitl-deny-note-${props.approval.id}`}
            onChange={(val) => denyNote.set(val)}
            onSubmit={() => void handleDecision("rejected", denyNote())}
          />
        </View>
      </If>

      <If when={isPending()}>
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <If when={props.enableShortcuts !== false}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {t("agent.perm.shortcutHints")}
            </Text>
          </If>
          <View class="flex-row items-center justify-end gap-2 flex-wrap ml-auto">
            <If
              when={!denyNoteOpen()}
              else={
                <ToneButton
                  variant="danger"
                  size="sm"
                  label={t("agent.perm.denyWithReason")}
                  busy={submittingDecision() === "rejected"}
                  disabled={isSubmitting()}
                  class={`shrink-0 ${isSubmitting() && submittingDecision() !== "rejected" ? "opacity-40" : ""}`}
                  testID={`approval-reject-${props.approval.id}`}
                  onPress={() => void handleDecision("rejected", denyNote())}
                />
              }
            >
              <ToneButton
                variant="ghost"
                size="sm"
                label={isEnLocale() ? "Reject" : "驳回"}
                busy={submittingDecision() === "rejected"}
                disabled={isSubmitting()}
                class={`min-w-[60px] shrink-0 ${isSubmitting() && submittingDecision() !== "rejected" ? "opacity-40" : ""}`}
                testID={`approval-reject-${props.approval.id}`}
                onPress={() => void handleDecision("rejected")}
              />
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("agent.perm.denyWithReason")}
                disabled={isSubmitting()}
                class={`shrink-0 ${isSubmitting() ? "opacity-40" : ""}`}
                testID={`hitl-deny-reason-toggle-${props.approval.id}`}
                onPress={() => denyNoteOpen.set(true)}
              />
            </If>
            <ToneButton
              variant="primary"
              size="sm"
              label={isEnLocale() ? "Approve" : "批准"}
              busy={submittingDecision() === "approved"}
              disabled={isSubmitting()}
              class={`min-w-[60px] shrink-0 ${isSubmitting() && submittingDecision() !== "approved" ? "opacity-40" : ""}`}
              testID={`approval-approve-${props.approval.id}`}
              onPress={() => void handleDecision("approved")}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

function normalizePatchForDiffView(path: string, rawDiff: string): string {
  const trimmed = rawDiff.trim();
  if (!trimmed) return "";
  if (
    /^---\s+/m.test(trimmed) &&
    /^\+\+\+\s+/m.test(trimmed)
  ) {
    return trimmed;
  }
  const cleanPath = path.replace(/^\/+/, "") || "file.txt";
  return `--- a/${cleanPath}\n+++ b/${cleanPath}\n${trimmed}`;
}

export function DiffPatchCollapsible(props: {
  patches: NodeDiffPatchItem[];
  nodeSlug?: string | null;
  harness?: string | null;
  summary?: string | null;
  testID?: string;
}): JSX.Element {
  const expanded = signal(false);
  const layoutMode = signal<"unified" | "split">("unified");
  const copiedPath = signal<string | null>(null);

  const totalAdded = () => props.patches.reduce((sum, p) => sum + p.added, 0);
  const totalDeleted = () => props.patches.reduce((sum, p) => sum + p.deleted, 0);

  const headline = () => {
    const target = [props.nodeSlug, props.harness].filter(Boolean).join(" · ");
    const prefix = target
      ? isEnLocale()
        ? `Workspace diff (${target})`
        : `工作区变更 (${target})`
      : isEnLocale()
        ? "Code Diff"
        : "代码变更 Diff";
    return isEnLocale()
      ? `${prefix} · ${props.patches.length} ${props.patches.length === 1 ? "file" : "files"}`
      : `${prefix} · ${props.patches.length} 个文件`;
  };

  const handleCopyDiff = async (patch: NodeDiffPatchItem) => {
    await copyTextSafe(patch.diff);
    copiedPath.set(patch.path);
    setTimeout(() => {
      if (copiedPath() === patch.path) copiedPath.set(null);
    }, 1800);
  };

  return (
    <View testID={props.testID} class="gap-1.5 w-full">
      <Button
        testID={props.testID ? `${props.testID}-toggle` : undefined}
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => expanded.update((v) => !v)}
        class="w-full px-3 py-1.5 rounded-[10px] bg-tint-field hover:bg-tint-strong flex-row items-center justify-between gap-2"
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="git-branch" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-xs font-medium text-foreground truncate">{headline()}</Text>
        </View>
        <View class="flex-row items-center gap-2 shrink-0">
          <Text class="text-xs font-mono text-added tabular-nums">{`+${totalAdded()}`}</Text>
          <Text class="text-xs font-mono text-destructive tabular-nums">{`-${totalDeleted()}`}</Text>
          <ToneIcon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size={12}
            class="tint-ink-tertiary"
          />
        </View>
      </Button>

      <If when={expanded()}>
        <View
          testID={props.testID ? `${props.testID}-body` : undefined}
          style={G2}
          class="rounded-[10px] border border-border bg-code-bg overflow-hidden gap-2 p-2.5"
        >
          <View class="flex-row items-center justify-between gap-2 px-0.5">
            <If when={Boolean(props.summary)} else={<View />}>
              <Text class="text-xs text-ink-secondary flex-1 truncate">{props.summary ?? ""}</Text>
            </If>
            <Button
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => layoutMode.update((m) => (m === "unified" ? "split" : "unified"))}
              class="h-6 px-2 rounded-sm bg-surface hover:bg-tint-field shrink-0 items-center justify-center"
            >
              <Text class="text-xs text-ink-secondary">
                {layoutMode() === "unified"
                  ? isEnLocale()
                    ? "Split"
                    : "分栏"
                  : isEnLocale()
                    ? "Unified"
                    : "合并"}
              </Text>
            </Button>
          </View>
          <Each of={props.patches} key={(p, idx) => `${p.path}:${idx}`}>
            {(patch) => {
              const lineCount = () => Math.max(4, patch().diff.split(/\r?\n/).length);
              const diffHeight = () => Math.min(340, Math.max(100, lineCount() * 21 + 24));
              return (
                <View class="rounded-[8px] border border-border bg-background overflow-hidden">
                  <View class="px-2.5 py-1.5 border-b border-border flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-mono font-medium text-foreground truncate flex-1">
                      {patch().path}
                    </Text>
                    <View class="flex-row items-center gap-2 shrink-0">
                      <Text class="text-xs font-mono text-added tabular-nums">
                        {`+${patch().added}`}
                      </Text>
                      <Text class="text-xs font-mono text-destructive tabular-nums">
                        {`-${patch().deleted}`}
                      </Text>
                      <Button
                        style={resolveMotionStyle(AGENT_MOTION.press)}
                        onPress={() => void handleCopyDiff(patch())}
                        class="px-1.5 py-0.5 rounded-[6px] hover:bg-tint-field"
                      >
                        <Text
                          class={`text-xs ${
                            copiedPath() === patch().path
                              ? "text-added font-medium"
                              : "text-ink-tertiary"
                          }`}
                        >
                          {copiedPath() === patch().path
                            ? isEnLocale()
                              ? "Copied"
                              : "已复制"
                            : isEnLocale()
                              ? "Copy"
                              : "复制"}
                        </Text>
                      </Button>
                    </View>
                  </View>
                  <View style={{ height: diffHeight() }} class="w-full">
                    <DiffView
                      patch={normalizePatchForDiffView(patch().path, patch().diff)}
                      language={patch().language ?? patch().path}
                      layout={layoutMode()}
                      highlighting={true}
                      lineNumbers={true}
                      softWrap={true}
                      fontSize={typographyPrefs().codeFontSize}
                      fontFamily={resolveMonoFontFamily(typographyPrefs().monoFamily)}
                      lineHeight={resolveDiffLineHeight(typographyPrefs())}
                      class="w-full h-full"
                    />
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

function resolveHarnessStatusPresentation(routingMode: string): {
  label: string;
  tone: "neutral" | "accent" | "warning" | "danger" | "success";
  icon: ToneIconName;
} {
  const mode = routingMode.trim().toLowerCase();
  if (mode === "local_unavailable") {
    return {
      label: isEnLocale() ? "Local Offline" : "本机节点离线",
      tone: "danger",
      icon: "alert-circle",
    };
  }
  if (mode === "fallback_to_cloud") {
    return {
      label: isEnLocale() ? "Fallback to Cloud" : "已回退云端",
      tone: "warning",
      icon: "alert-circle",
    };
  }
  if (mode === "local_ready") {
    return {
      label: isEnLocale() ? "Local Ready" : "本机算力就绪",
      tone: "success",
      icon: "cpu",
    };
  }
  if (mode === "cloud_only") {
    return {
      label: isEnLocale() ? "Cloud Execution" : "云端执行",
      tone: "neutral",
      icon: "info",
    };
  }
  return {
    label: routingMode,
    tone: "neutral",
    icon: "cpu",
  };
}

export function HarnessStatusBanner(props: {
  status: HarnessStatusBlockData;
  testID?: string;
}): JSX.Element {
  const presentation = () => resolveHarnessStatusPresentation(props.status.routingMode);
  const iconTint = () => {
    const tone = presentation().tone;
    if (tone === "danger") return "tint-destructive";
    if (tone === "warning") return "tint-warning";
    if (tone === "success") return "tint-added";
    return "tint-ink-secondary";
  };

  return (
    <View
      testID={props.testID}
      style={G2}
      class="w-full rounded-lg border border-border bg-tint-group px-3 py-2 flex-row items-start gap-2.5"
    >
      <View class="pt-0.5 shrink-0">
        <ToneIcon name={presentation().icon} size={14} class={iconTint()} />
      </View>
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <ToneBadge label={presentation().label} tone={presentation().tone} />
          <If when={Boolean(props.status.computeNodeId)}>
            <View class="rounded-sm bg-tint-field px-1.5 py-0.5">
              <Text class="text-xs font-mono text-foreground">
                {props.status.computeNodeId ?? ""}
              </Text>
            </View>
          </If>
          <If when={Boolean(props.status.harness)}>
            <Text class="text-xs font-mono text-ink-tertiary">
              {props.status.harness ?? ""}
            </Text>
          </If>
        </View>
        <Text class="text-xs text-ink-secondary leading-relaxed">
          {props.status.message}
        </Text>
      </View>
    </View>
  );
}

/* ── Unified MessageRichBody Powered by Native Incremental `<TextView>` ── */

const CHAT_TEXT_VIEW_EXTENSIONS: MarkdownExtension[] = [
  { name: "tool_trace", language: "tool_trace" },
  { name: "harness_status", language: "harness_status" },
  { name: "diff_patch", language: "diff_patch" },
  { name: "node_run_task", language: "node_run_task" },
  { name: "diff", language: "diff" },
  { name: "patch", language: "patch" },
  { name: "chart", language: "chart" },
  { name: "plot", language: "plot" },
];

export interface MessageRichBodyProps {
  content: string;
  streaming?: boolean;
  isUser?: boolean;
  liveToolSteps?: ToolTraceStep[];
  approvalsById?: Map<string, ApprovalItem>;
  onDecideApproval?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => void | Promise<void>;
  onSendToTerminal?: (code: string) => void;
  onSaveAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  onLinkPress?: (url: string) => void;
  onOpenFdbUri?: (ref: FdbUriRef) => void;
  searchMatches?: TextViewRange[];
  currentSearchMatch?: number | null;
  testIDPrefix?: string;
}

export function MessageRichBody(props: MessageRichBodyProps): JSX.Element {
  const fdbRefs = () => extractFdbUriRefs(props.content);
  const firstTokenMotion = createFirstTokenRevealMotion(Boolean(props.streaming));
  const hasContent = () => props.content.trim().length > 0;
  const userHasMarkdown = () => Boolean(props.isUser && /```/.test(props.content));

  const handleLinkPress = (ev: { url: string }) => {
    if (props.onLinkPress) {
      props.onLinkPress(ev.url);
    }
    const fdb = parseFdbUri(ev.url);
    if (fdb) {
      props.onOpenFdbUri?.(fdb);
      return;
    }
    const parsed = parseFileLineLink(ev.url);
    if (parsed) {
      props.onOpenFileLink?.(parsed);
    }
  };

  let customBlockIdx = props.content.trimStart().startsWith("```") ? 0 : 1;

  const renderCustomNode = (node: TextViewCustomNode): JSX.Element => {
    const body = node.text ?? "";
    const currentIdx = customBlockIdx;
    customBlockIdx += 1;
    if (node.name === "tool_trace") {
      const steps = parseToolTraceBlock(body);
      if (steps.length > 0) {
        return (
          <ToolGroupBlock
            steps={toolTraceStepsToUnifiedSteps(steps)}
            approvalsById={props.approvalsById}
            onDecideApproval={props.onDecideApproval}
            testIDPrefix={
              props.testIDPrefix ? `${props.testIDPrefix}-trace-${currentIdx}` : undefined
            }
          />
        );
      }
      return <View />;
    }

    if (node.name === "harness_status") {
      const parsedStatus = parseHarnessStatusBlock(body);
      if (parsedStatus) {
        return (
          <HarnessStatusBanner
            status={parsedStatus}
            testID={
              props.testIDPrefix
                ? `${props.testIDPrefix}-harness-status-${currentIdx}`
                : undefined
            }
          />
        );
      }
      if (props.streaming) {
        return (
          <View class="rounded-lg border border-border bg-tint-group px-3 py-2 flex-row items-center gap-2">
            <ToneIcon name="cpu" size={13} class="tint-ink-tertiary shrink-0" />
            <Text class="text-xs text-ink-secondary">
              {isEnLocale() ? "Syncing compute-node status…" : "正在同步本机算力状态…"}
            </Text>
          </View>
        );
      }
      return <View />;
    }

    if (DIFF_PATCH_LANGS.has(node.name)) {
      const parsed = parseDiffPatchBlock(body, node.name);
      if (parsed && parsed.patches.length > 0) {
        return (
          <DiffPatchCollapsible
            patches={parsed.patches}
            nodeSlug={parsed.nodeSlug}
            harness={parsed.harness}
            summary={parsed.summary}
            testID={props.testIDPrefix ? `${props.testIDPrefix}-diff-${currentIdx}` : undefined}
          />
        );
      }
      return (
        <CodeBlockCard
          language={node.name}
          code={body}
          streaming={props.streaming}
          onSendToTerminal={props.onSendToTerminal}
          onSaveAsPage={props.onSaveAsPage}
        />
      );
    }

    if (node.name === "chart" || node.name === "plot") {
      const spec = parseChatChartSpec(body);
      if (spec) {
        return (
          <ChatInlineChartCard
            spec={spec}
            testID={props.testIDPrefix ? `${props.testIDPrefix}-chart` : undefined}
          />
        );
      }
      if (props.streaming) {
        return (
          <View class="rounded-md bg-tint-field px-3 py-2 flex-row items-center gap-2">
            <ToneIcon name="layers" size={13} class="tint-ink-tertiary shrink-0" />
            <Text class="text-xs text-ink-secondary">
              {isEnLocale() ? "Rendering chart…" : "正在生成图表…"}
            </Text>
          </View>
        );
      }
      return (
        <CodeBlockCard
          language="json"
          code={body}
          streaming={false}
          onSaveAsPage={props.onSaveAsPage}
        />
      );
    }

    return (
      <Text class="text-sm font-mono text-foreground">{body}</Text>
    );
  };

  let settledCodeIdx = 0;

  return (
    <View class="gap-2 w-full">
      <If when={Boolean(props.liveToolSteps && props.liveToolSteps.length > 0)}>
        <ToolGroupBlock
          steps={toolTraceStepsToUnifiedSteps(props.liveToolSteps ?? [])}
          approvalsById={props.approvalsById}
          onDecideApproval={props.onDecideApproval}
          testIDPrefix={props.testIDPrefix ? `${props.testIDPrefix}-live-trace` : undefined}
        />
      </If>

      <If
        when={hasContent()}
        else={
          <If when={Boolean(props.streaming)}>
            <TtftBreathingSlot />
          </If>
        }
      >
        <View style={props.streaming ? firstTokenMotion.style : undefined} class="gap-2 w-full">
          <If
            when={!props.isUser || userHasMarkdown()}
            else={
              <Text
                style={{ fontWeight: typographyPrefs().uiFontWeight }}
                class="text-base text-foreground leading-relaxed"
              >
                {props.content}
              </Text>
            }
          >
            <TextView
              markdown={
                props.isUser
                  ? props.content
                  : linkifyFileLineRefs(dedupeEchoedHarnessStatusMarkdown(props.content))
              }
              options={getToneMarkdownOptions(Boolean(props.streaming && !props.isUser))}
              extensions={props.isUser ? undefined : CHAT_TEXT_VIEW_EXTENSIONS}
              renderCustom={props.isUser ? undefined : renderCustomNode}
              classes={TONE_MARKDOWN_CLASSES}
              styles={buildToneMarkdownStyles(typographyPrefs())}
              selectable={true}
              links="report"
              codeBlockLanguageLabel={Boolean(props.streaming)}
              codeBlockActions={
                props.streaming
                  ? [{ id: "copy", label: isEnLocale() ? "Copy code" : t("agent.code.copy") }]
                  : undefined
              }
              searchMatches={props.searchMatches}
              currentSearchMatch={props.currentSearchMatch}
              streamingCaret={props.streaming && !props.isUser ? <StreamingCaret /> : undefined}
              onLinkPress={handleLinkPress}
              renderCodeBlock={
                props.streaming
                  ? undefined
                  : (cb: TextViewCodeBlock) => {
                      const currentIdx = settledCodeIdx;
                      settledCodeIdx += 1;
                      return (
                        <CodeBlockCard
                          language={cb.language || "text"}
                          code={cb.code}
                          streaming={false}
                          testIDPrefix={
                            props.testIDPrefix
                              ? `${props.testIDPrefix}-code-${currentIdx}`
                              : undefined
                          }
                          onSendToTerminal={props.onSendToTerminal}
                          onSaveAsPage={props.onSaveAsPage}
                        />
                      );
                    }
              }
              class="text-base text-foreground"
            />
          </If>
        </View>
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
                  class="px-2.5 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 max-w-full"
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
