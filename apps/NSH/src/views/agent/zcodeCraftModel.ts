/**
 * Pure TypeScript helpers for ZCode 100x GPUI Craft Refinements:
 * - Session-scoped bounded LRU expand-state store (default cap 200 entries)
 * - Turn-level 「已工作 Ns」 process rollup summary computation
 * - Selection / passage quote follow-up extraction, deduplication, and structured formatting
 */
import type { TextViewRef } from "nsh/base";
import type { SelectionReferenceItem } from "./agentTypes";
import {
  computeTurnWorkSummary,
  groupConsecutiveToolSteps,
  type UnifiedToolStep,
} from "./zcodeChatModel";

/* ── 1. Session-Scoped Bounded LRU Expand-State Store (max 200) ───────── */

export const DEFAULT_EXPAND_STATE_LRU_CAP = 200;

export interface BoundedExpandStateStore {
  get(key: string): boolean | undefined;
  set(key: string, expanded: boolean): void;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  size(): number;
  keys(): string[];
  resetForScope(scopeId: string): void;
}

export function createBoundedExpandStateStore(
  maxEntries = DEFAULT_EXPAND_STATE_LRU_CAP,
): BoundedExpandStateStore {
  const cap = Math.max(1, Math.floor(maxEntries));
  const map = new Map<string, boolean>();
  let activeScopeId: string | null = null;

  return {
    get(key: string): boolean | undefined {
      if (!map.has(key)) return undefined;
      const val = map.get(key)!;
      map.delete(key);
      map.set(key, val);
      return val;
    },
    set(key: string, expanded: boolean): void {
      if (!key) return;
      if (map.has(key)) {
        map.delete(key);
      }
      map.set(key, expanded);
      while (map.size > cap) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    has(key: string): boolean {
      return map.has(key);
    },
    delete(key: string): boolean {
      return map.delete(key);
    },
    clear(): void {
      map.clear();
    },
    size(): number {
      return map.size;
    },
    keys(): string[] {
      return Array.from(map.keys());
    },
    resetForScope(scopeId: string): void {
      if (activeScopeId !== null && activeScopeId !== scopeId) {
        map.clear();
      }
      activeScopeId = scopeId;
    },
  };
}

/* ── 2. Turn-Level 「已工作 Ns」 Process Rollup ────────────────────────── */

export interface TurnProcessRollupInput {
  streaming: boolean;
  steps: readonly UnifiedToolStep[];
  hasReasoning?: boolean;
  reasoningElapsedMs?: number | null;
  hasFinalProse?: boolean;
}

export interface TurnProcessRollupSummary {
  shouldRollup: boolean;
  totalDurationMs: number;
  totalSteps: number;
  blockCount: number;
  hasReasoning: boolean;
  hasError: boolean;
  formattedDuration: string;
}

export function formatTurnWorkedDuration(totalDurationMs?: number | null): string {
  if (
    totalDurationMs === null ||
    totalDurationMs === undefined ||
    !Number.isFinite(totalDurationMs) ||
    totalDurationMs <= 0
  ) {
    return "";
  }
  const totalSec = totalDurationMs / 1000;
  if (totalSec < 10) {
    return `${totalSec.toFixed(1)}s`;
  }
  if (totalSec < 60) {
    return `${Math.round(totalSec)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

export function computeTurnProcessRollup(
  input: TurnProcessRollupInput,
): TurnProcessRollupSummary {
  const blocks = groupConsecutiveToolSteps(input.steps);
  const work = computeTurnWorkSummary(input.steps);
  const reasoningMs =
    typeof input.reasoningElapsedMs === "number" &&
    Number.isFinite(input.reasoningElapsedMs) &&
    input.reasoningElapsedMs > 0
      ? input.reasoningElapsedMs
      : 0;
  const totalDurationMs = reasoningMs + work.totalDurationMs;
  const hasReasoning = Boolean(input.hasReasoning);
  const hasError = work.failedCount > 0;
  const isCompleted = !input.streaming && !work.running;

  const shouldRollup =
    isCompleted &&
    ((hasReasoning && work.totalSteps > 0) ||
      blocks.length >= 2 ||
      work.totalSteps >= 3 ||
      (hasReasoning && Boolean(input.hasFinalProse)));

  return {
    shouldRollup,
    totalDurationMs,
    totalSteps: work.totalSteps,
    blockCount: blocks.length,
    hasReasoning,
    hasError,
    formattedDuration: formatTurnWorkedDuration(totalDurationMs),
  };
}

/* ── 3. Selection / Passage Quote Follow-Up Helpers ───────────────────── */

export const MAX_SELECTION_REFERENCES = 6;
const DEFAULT_EXCERPT_MAX_CHARS = 72;
const DEFAULT_FULL_TEXT_MAX_CHARS = 360;

function normalizeQuoteWhitespace(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
}

function stripToolTraceAndFences(content: string): string {
  return content
    .replace(/```tool_trace[\s\S]*?```/gi, "")
    .replace(/<!--\s*fdb:compaction[\s\S]*?-->/g, "")
    .trim();
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(8, maxChars - 1)).trimEnd()}…`;
}

export function extractSelectionOrPassageText(params: {
  selectedText?: string | null;
  content: string;
  maxExcerptChars?: number;
  maxFullChars?: number;
}): { excerpt: string; fullText: string; fromSelection: boolean } | null {
  const maxExcerpt = Math.max(16, params.maxExcerptChars ?? DEFAULT_EXCERPT_MAX_CHARS);
  const maxFull = Math.max(maxExcerpt, params.maxFullChars ?? DEFAULT_FULL_TEXT_MAX_CHARS);

  const selectedClean = normalizeQuoteWhitespace(params.selectedText ?? "");
  if (selectedClean.length > 0) {
    const fullText = truncateWithEllipsis(selectedClean, maxFull);
    const singleLine = selectedClean.replace(/\s+/g, " ");
    return {
      excerpt: truncateWithEllipsis(singleLine, maxExcerpt),
      fullText,
      fromSelection: true,
    };
  }

  const stripped = stripToolTraceAndFences(params.content ?? "");
  if (!stripped) return null;

  const paragraphs = stripped
    .split(/\n{2,}/)
    .map((p) => p.replace(/```[a-zA-Z0-9_+-]*\n?/g, "").trim())
    .filter((p) => p.length > 0);
  const chosen = paragraphs[0] ?? stripped;
  const normalized = normalizeQuoteWhitespace(chosen);
  if (!normalized) return null;

  const fullText = truncateWithEllipsis(normalized, maxFull);
  const singleLine = normalized.replace(/\s+/g, " ");
  return {
    excerpt: truncateWithEllipsis(singleLine, maxExcerpt),
    fullText,
    fromSelection: false,
  };
}

let selectionRefSeq = 0;

export function createSelectionReferenceItem(params: {
  messageId: string;
  senderLabel: string;
  content: string;
  selectedText?: string | null;
  id?: string;
}): SelectionReferenceItem | null {
  const extracted = extractSelectionOrPassageText({
    selectedText: params.selectedText,
    content: params.content,
  });
  if (!extracted) return null;
  selectionRefSeq += 1;
  return {
    id: params.id ?? `selref-${params.messageId}-${selectionRefSeq}`,
    messageId: params.messageId,
    senderLabel: params.senderLabel,
    excerpt: extracted.excerpt,
    fullText: extracted.fullText,
    fromSelection: extracted.fromSelection,
  };
}

function selectionRefDedupKey(item: Pick<SelectionReferenceItem, "messageId" | "fullText">): string {
  const norm = item.fullText.replace(/\s+/g, " ").trim().toLowerCase();
  return `${item.messageId}::${norm}`;
}

export function appendSelectionReference(
  list: readonly SelectionReferenceItem[],
  next: SelectionReferenceItem,
  maxItems = MAX_SELECTION_REFERENCES,
): { list: SelectionReferenceItem[]; added: boolean } {
  const nextKey = selectionRefDedupKey(next);
  const nextTextNorm = next.fullText.replace(/\s+/g, " ").trim().toLowerCase();
  const duplicate = list.some(
    (item) =>
      selectionRefDedupKey(item) === nextKey ||
      item.fullText.replace(/\s+/g, " ").trim().toLowerCase() === nextTextNorm,
  );
  if (duplicate) {
    return { list: [...list], added: false };
  }
  const merged = [...list, next];
  const cap = Math.max(1, maxItems);
  if (merged.length > cap) {
    merged.splice(0, merged.length - cap);
  }
  return { list: merged, added: true };
}

export function removeSelectionReference(
  list: readonly SelectionReferenceItem[],
  id: string,
): SelectionReferenceItem[] {
  return list.filter((item) => item.id !== id);
}

export function formatSelectionReferencesPrefix(
  refs: readonly SelectionReferenceItem[],
  tagLabel = "引用",
): string {
  if (refs.length === 0) return "";
  return refs
    .map((ref) => {
      const lines = ref.fullText.split(/\r?\n/);
      const firstLine = lines[0] ?? "";
      const rest = lines.slice(1).map((line) => `> ${line}`);
      const header = ref.senderLabel
        ? `> [${tagLabel} · ${ref.senderLabel}] ${firstLine}`
        : `> [${tagLabel}] ${firstLine}`;
      return [header, ...rest].join("\n");
    })
    .join("\n\n");
}

export function prependSelectionReferences(
  refs: readonly SelectionReferenceItem[],
  userText: string,
  tagLabel = "引用",
): string {
  const trimmed = userText.trim();
  const prefix = formatSelectionReferencesPrefix(refs, tagLabel);
  if (!prefix) return trimmed;
  if (!trimmed) return prefix;
  return `${prefix}\n\n${trimmed}`;
}

/**
 * Safely probes active selected text from a native `TextViewRef` if the runtime exposes
 * selection inspection methods, degrading cleanly to `""` in headless harnesses.
 */
export function readTextViewSelectedText(ref: TextViewRef | null | undefined): string {
  if (!ref || typeof ref !== "object") return "";
  const candidate = ref as unknown as {
    getSelectedText?: () => unknown;
    selectedText?: unknown;
    getSelection?: () => unknown;
  };
  try {
    if (typeof candidate.getSelectedText === "function") {
      const res = candidate.getSelectedText();
      if (typeof res === "string" && res.trim()) return res.trim();
    }
    if (typeof candidate.selectedText === "function") {
      const res = (candidate.selectedText as () => unknown)();
      if (typeof res === "string" && res.trim()) return res.trim();
    } else if (typeof candidate.selectedText === "string" && candidate.selectedText.trim()) {
      return candidate.selectedText.trim();
    }
    if (typeof candidate.getSelection === "function") {
      const sel = candidate.getSelection();
      if (typeof sel === "string" && sel.trim()) return sel.trim();
      if (sel && typeof sel === "object") {
        const text = (sel as { text?: unknown }).text;
        if (typeof text === "string" && text.trim()) return text.trim();
      }
    }
  } catch {
    return "";
  }
  return "";
}
