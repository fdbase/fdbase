"use client";

/* @tone-ui-primitive */

import { TONE_ICON_STROKE, ToneFileIcon } from "@/components/ui/icons";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import { diffWordsWithSpace, structuredPatch } from "diff";
import { Check, RotateCcw, UnfoldVertical, X } from "lucide-react";
import * as React from "react";

export interface ToneDiffLine {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  content: string;
}

export interface ToneDiffHunk {
  id: string;
  header: string;
  lines: ReadonlyArray<ToneDiffLine>;
  decision?: "pending" | "accepted" | "rejected";
}

export interface ToneDiffFile {
  id: string;
  filename: string;
  language?: string;
  hunks: ReadonlyArray<ToneDiffHunk>;
}

export interface ToneDiffViewerProps {
  /** Single-file filename (optional when `files` is provided) */
  filename?: string;
  language?: string;
  /** Single-file hunks (optional when `files` is provided) */
  hunks?: ReadonlyArray<ToneDiffHunk>;
  /** Multi-file diff tabs; when provided, overrides single-file `filename`/`hunks` */
  files?: ReadonlyArray<ToneDiffFile>;
  /** Controlled active file id in multi-file mode */
  activeFileId?: string;
  /** Called when the user switches files in multi-file mode */
  onActiveFileChange?: (id: string) => void;
  /** Consecutive context line threshold before folding middle rows (default `6`, `0` disables folding) */
  collapseThreshold?: number;
  viewMode?: "unified" | "split";
  defaultViewMode?: "unified" | "split";
  onViewModeChange?: (mode: "unified" | "split") => void;
  onDecision?: (hunkId: string, decision: "accepted" | "rejected" | "pending") => void;
  /** Read-only display mode: hides per-hunk accept/reject buttons and header "Accept all" button. */
  readOnly?: boolean;
  /** Optional raw before/after text to auto-generate Myers diff hunks via `diff` (`structuredPatch`). */
  oldCode?: string;
  newCode?: string;
  onApplyAll?: () => void;
  locale?: ToneLocale;
  className?: string;
}

const MAX_INLINE_DIFF_PAIRS = 120;
const LARGE_DIFF_BYTES = 100_000;
const LARGE_DIFF_LINES = 1_500;
const INITIAL_VISIBLE_LINES = 300;
const INITIAL_VISIBLE_HUNKS = 8;

const DIFF_LABELS_ZH = {
  changedFiles: "变更文件列表",
  viewMode: "差异视图模式",
  unified: "合并视图",
  split: "分栏对比",
  acceptAll: "全部接受",
  reject: "拒绝",
  accept: "接受",
  accepted: "已接受",
  rejected: "已拒绝",
  undo: "撤销",
  expandHidden: (count: number) => `展开隐藏的 ${count} 行上下文`,
  largeDiffNotice: (lines: number, hunks: number) =>
    `变更内容较长，已优先展示前段差异（剩余 ${lines} 行 / ${hunks} 段）`,
  expandRemaining: "展开剩余变更",
} as const;

const DIFF_LABELS_EN = {
  changedFiles: "Changed files",
  viewMode: "Diff view mode",
  unified: "Unified",
  split: "Side-by-Side",
  acceptAll: "Accept all",
  reject: "Reject",
  accept: "Accept",
  accepted: "Accepted",
  rejected: "Rejected",
  undo: "Undo",
  expandHidden: (count: number) => `Expand ${count} hidden lines`,
  largeDiffNotice: (lines: number, hunks: number) =>
    `Large diff truncated for responsiveness (${lines} lines / ${hunks} hunks remaining)`,
  expandRemaining: "Expand remaining changes",
} as const;

interface WordDiffSegment {
  text: string;
  changed: boolean;
}

export function createToneDiffHunks(
  oldCode: string,
  newCode: string,
  options?: { filename?: string; context?: number },
): ToneDiffHunk[] {
  const file = options?.filename ?? "file";
  const patch = structuredPatch(file, file, oldCode, newCode, "", "", {
    context: options?.context ?? 3,
  });
  return patch.hunks.map((hunk, idx) => {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    const lines: ToneDiffLine[] = [];
    for (const raw of hunk.lines) {
      if (raw.startsWith("\\")) continue;
      const prefix = raw[0];
      const content = raw.slice(1);
      if (prefix === "+") {
        lines.push({ kind: "add", newLine: newLine++, content });
      } else if (prefix === "-") {
        lines.push({ kind: "del", oldLine: oldLine++, content });
      } else {
        lines.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, content });
      }
    }
    return {
      id: `hunk-${idx + 1}`,
      header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      lines,
    };
  });
}

function computeWordDiffPair(
  oldText: string,
  newText: string,
): { oldSegs: WordDiffSegment[]; newSegs: WordDiffSegment[] } {
  if (oldText === newText) {
    return {
      oldSegs: [{ text: oldText, changed: false }],
      newSegs: [{ text: newText, changed: false }],
    };
  }
  const parts = diffWordsWithSpace(oldText, newText);
  const hasShared = parts.some((p) => !p.added && !p.removed && p.value.trim().length > 0);
  if (!hasShared) {
    return {
      oldSegs: [{ text: oldText, changed: false }],
      newSegs: [{ text: newText, changed: false }],
    };
  }
  const oldSegs: WordDiffSegment[] = [];
  const newSegs: WordDiffSegment[] = [];
  for (const part of parts) {
    if (part.removed) {
      oldSegs.push({ text: part.value, changed: true });
    } else if (part.added) {
      newSegs.push({ text: part.value, changed: true });
    } else {
      oldSegs.push({ text: part.value, changed: false });
      newSegs.push({ text: part.value, changed: false });
    }
  }
  return {
    oldSegs: oldSegs.length > 0 ? oldSegs : [{ text: "", changed: false }],
    newSegs: newSegs.length > 0 ? newSegs : [{ text: "", changed: false }],
  };
}

function computeInlineDiffMap(
  lines: ReadonlyArray<ToneDiffLine>,
  pairBudget: { remaining: number } = { remaining: MAX_INLINE_DIFF_PAIRS },
): Map<number, WordDiffSegment[]> {
  const segMap = new Map<number, WordDiffSegment[]>();
  if (pairBudget.remaining <= 0) return segMap;
  let i = 0;
  while (i < lines.length && pairBudget.remaining > 0) {
    if (lines[i].kind === "context") {
      i += 1;
      continue;
    }
    const delIndices: number[] = [];
    const addIndices: number[] = [];
    while (i < lines.length && lines[i].kind !== "context") {
      if (lines[i].kind === "del") delIndices.push(i);
      else addIndices.push(i);
      i += 1;
    }
    const pairCount = Math.min(delIndices.length, addIndices.length);
    for (let k = 0; k < pairCount; k += 1) {
      if (pairBudget.remaining <= 0) break;
      const delIdx = delIndices[k]!;
      const addIdx = addIndices[k]!;
      const oldLine = lines[delIdx]!.content;
      const newLine = lines[addIdx]!.content;
      if (oldLine.length + newLine.length > 2_000) continue;
      pairBudget.remaining -= 1;
      const { oldSegs, newSegs } = computeWordDiffPair(oldLine, newLine);
      segMap.set(delIdx, oldSegs);
      segMap.set(addIdx, newSegs);
    }
  }
  return segMap;
}

type UnifiedDiffEntry =
  | { type: "line"; line: ToneDiffLine; lineIndex: number }
  | { type: "collapsed"; collapseKey: string; count: number };

function buildUnifiedDisplayEntries(
  lines: ReadonlyArray<ToneDiffLine>,
  hunkKey: string,
  collapseThreshold: number,
  expandedKeys: ReadonlySet<string>,
): UnifiedDiffEntry[] {
  const entries: UnifiedDiffEntry[] = [];
  if (collapseThreshold <= 0) {
    lines.forEach((line, idx) => entries.push({ type: "line", line, lineIndex: idx }));
    return entries;
  }

  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== "context") {
      entries.push({ type: "line", line: lines[i], lineIndex: i });
      i += 1;
      continue;
    }
    const runStart = i;
    while (i < lines.length && lines[i].kind === "context") {
      i += 1;
    }
    const runEnd = i;
    const runLen = runEnd - runStart;
    const collapseKey = `${hunkKey}::ctx::${runStart}`;
    if (runLen >= collapseThreshold && !expandedKeys.has(collapseKey)) {
      const keepHead = runStart === 0 ? 0 : 2;
      const keepTail = runEnd === lines.length ? 0 : 2;
      const hiddenStart = runStart + keepHead;
      const hiddenEnd = runEnd - keepTail;
      const hiddenCount = hiddenEnd - hiddenStart;
      if (hiddenCount >= 2) {
        for (let k = runStart; k < hiddenStart; k += 1) {
          entries.push({ type: "line", line: lines[k], lineIndex: k });
        }
        entries.push({ type: "collapsed", collapseKey, count: hiddenCount });
        for (let k = hiddenEnd; k < runEnd; k += 1) {
          entries.push({ type: "line", line: lines[k], lineIndex: k });
        }
        continue;
      }
    }
    for (let k = runStart; k < runEnd; k += 1) {
      entries.push({ type: "line", line: lines[k], lineIndex: k });
    }
  }
  return entries;
}

type SplitDiffEntry =
  | {
      type: "row";
      left: ToneDiffLine | null;
      leftSegments?: WordDiffSegment[];
      right: ToneDiffLine | null;
      rightSegments?: WordDiffSegment[];
    }
  | { type: "collapsed"; collapseKey: string; count: number };

function buildSplitRows(
  lines: ReadonlyArray<ToneDiffLine>,
  hunkKey: string,
  collapseThreshold: number,
  expandedKeys: ReadonlySet<string>,
  segMap: Map<number, WordDiffSegment[]>,
): SplitDiffEntry[] {
  const entries: SplitDiffEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.kind === "context") {
      const runStart = i;
      while (i < lines.length && lines[i].kind === "context") {
        i += 1;
      }
      const runEnd = i;
      const runLen = runEnd - runStart;
      const collapseKey = `${hunkKey}::ctx::${runStart}`;
      if (collapseThreshold > 0 && runLen >= collapseThreshold && !expandedKeys.has(collapseKey)) {
        const keepHead = runStart === 0 ? 0 : 2;
        const keepTail = runEnd === lines.length ? 0 : 2;
        const hiddenStart = runStart + keepHead;
        const hiddenEnd = runEnd - keepTail;
        const hiddenCount = hiddenEnd - hiddenStart;
        if (hiddenCount >= 2) {
          for (let k = runStart; k < hiddenStart; k += 1) {
            entries.push({ type: "row", left: lines[k], right: lines[k] });
          }
          entries.push({ type: "collapsed", collapseKey, count: hiddenCount });
          for (let k = hiddenEnd; k < runEnd; k += 1) {
            entries.push({ type: "row", left: lines[k], right: lines[k] });
          }
          continue;
        }
      }
      for (let k = runStart; k < runEnd; k += 1) {
        entries.push({ type: "row", left: lines[k], right: lines[k] });
      }
      continue;
    }

    const dels: Array<{ line: ToneDiffLine; idx: number }> = [];
    const adds: Array<{ line: ToneDiffLine; idx: number }> = [];
    while (i < lines.length && lines[i].kind !== "context") {
      if (lines[i].kind === "del") dels.push({ line: lines[i], idx: i });
      else adds.push({ line: lines[i], idx: i });
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let j = 0; j < count; j += 1) {
      const leftItem = dels[j] ?? null;
      const rightItem = adds[j] ?? null;
      entries.push({
        type: "row",
        left: leftItem?.line ?? null,
        leftSegments: leftItem ? segMap.get(leftItem.idx) : undefined,
        right: rightItem?.line ?? null,
        rightSegments: rightItem ? segMap.get(rightItem.idx) : undefined,
      });
    }
  }
  return entries;
}

function renderDiffLineContent(
  content: string,
  kind: "context" | "add" | "del",
  segments?: WordDiffSegment[],
): React.ReactNode {
  if (!segments || kind === "context") return content;
  return segments.map((seg, idx) =>
    seg.changed ? (
      <mark
        key={idx}
        style={{
          backgroundColor:
            kind === "add"
              ? "color-mix(in srgb, var(--tone-success) 24%, transparent)"
              : "color-mix(in srgb, var(--tone-danger) 24%, transparent)",
          color: kind === "add" ? "var(--tone-success-ink)" : "var(--tone-danger-ink)",
        }}
        className="rounded-[var(--tone-radius-sm)] px-0.5 text-inherit"
      >
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={idx}>{seg.text}</React.Fragment>
    ),
  );
}

function countFileDiffStats(hunks: ReadonlyArray<ToneDiffHunk>): { adds: number; dels: number } {
  let adds = 0;
  let dels = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.kind === "add") adds += 1;
      else if (l.kind === "del") dels += 1;
    }
  }
  return { adds, dels };
}

function measureHunksSize(hunks: ReadonlyArray<ToneDiffHunk>): { lines: number; bytes: number } {
  let lines = 0;
  let bytes = 0;
  for (const h of hunks) {
    lines += h.lines.length;
    for (const l of h.lines) {
      bytes += l.content.length + 2;
    }
  }
  return { lines, bytes };
}

function sliceVisibleHunks(hunks: ReadonlyArray<ToneDiffHunk>): {
  visibleHunks: ReadonlyArray<ToneDiffHunk>;
  hiddenLines: number;
  hiddenHunks: number;
} {
  const visible: ToneDiffHunk[] = [];
  let lineCount = 0;
  let hiddenLines = 0;
  let hiddenHunks = 0;

  for (let idx = 0; idx < hunks.length; idx += 1) {
    const hunk = hunks[idx]!;
    if (visible.length >= INITIAL_VISIBLE_HUNKS || lineCount >= INITIAL_VISIBLE_LINES) {
      hiddenHunks += 1;
      hiddenLines += hunk.lines.length;
      continue;
    }
    const remainingBudget = INITIAL_VISIBLE_LINES - lineCount;
    if (hunk.lines.length <= remainingBudget) {
      visible.push(hunk);
      lineCount += hunk.lines.length;
    } else if (visible.length === 0 || remainingBudget >= 30) {
      visible.push({
        ...hunk,
        lines: hunk.lines.slice(0, remainingBudget),
      });
      lineCount += remainingBudget;
      hiddenLines += hunk.lines.length - remainingBudget;
      hiddenHunks += 1;
    } else {
      hiddenHunks += 1;
      hiddenLines += hunk.lines.length;
    }
  }

  return { visibleHunks: visible, hiddenLines, hiddenHunks };
}

export function ToneDiffViewer({
  filename,
  language,
  hunks,
  oldCode,
  newCode,
  files,
  activeFileId: controlledFileId,
  onActiveFileChange,
  collapseThreshold = 6,
  viewMode: controlledMode,
  defaultViewMode = "unified",
  onViewModeChange,
  onDecision,
  readOnly = false,
  onApplyAll,
  locale: localeProp,
  className = "",
}: ToneDiffViewerProps) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const labels = isZh ? DIFF_LABELS_ZH : DIFF_LABELS_EN;
  const interactive = !readOnly && Boolean(onDecision);
  const [internalMode, setInternalMode] = React.useState<"unified" | "split">(defaultViewMode);
  const [internalDecisions, setInternalDecisions] = React.useState<
    Record<string, "pending" | "accepted" | "rejected">
  >({});
  const [internalFileId, setInternalFileId] = React.useState<string>(() => files?.[0]?.id ?? "");
  const [expandedContexts, setExpandedContexts] = React.useState<Set<string>>(() => new Set());
  const [expandedLargeFiles, setExpandedLargeFiles] = React.useState<Set<string>>(() => new Set());

  const computedHunks = React.useMemo(() => {
    if (hunks && hunks.length > 0) return hunks;
    if (oldCode !== undefined && newCode !== undefined) {
      return createToneDiffHunks(oldCode, newCode, { filename });
    }
    return hunks ?? [];
  }, [hunks, oldCode, newCode, filename]);

  const hasMultiFiles = Boolean(files && files.length > 0);
  const activeFile: ToneDiffFile = React.useMemo(() => {
    if (files && files.length > 0) {
      const targetId = controlledFileId ?? internalFileId;
      return files.find((f) => f.id === targetId) ?? files[0]!;
    }
    return {
      id: "__single__",
      filename: filename ?? "untitled",
      language,
      hunks: computedHunks,
    };
  }, [files, controlledFileId, internalFileId, filename, language, computedHunks]);

  const activeHunks = activeFile.hunks;

  const selectFile = (id: string) => {
    if (controlledFileId === undefined) setInternalFileId(id);
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    onActiveFileChange?.(id);
  };

  const mode = controlledMode ?? internalMode;
  const setMode = (next: "unified" | "split") => {
    if (!controlledMode) setInternalMode(next);
    onViewModeChange?.(next);
  };

  const decisionKey = (hunkId: string) => `${activeFile.id}::${hunkId}`;

  const getDecision = (hunk: ToneDiffHunk): "pending" | "accepted" | "rejected" =>
    hunk.decision ?? internalDecisions[decisionKey(hunk.id)] ?? "pending";

  const handleDecision = (hunkId: string, decision: "accepted" | "rejected" | "pending") => {
    setInternalDecisions((prev) => ({ ...prev, [decisionKey(hunkId)]: decision }));
    onDecision?.(hunkId, decision);
  };

  const expandContextBlock = (key: string) => {
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    setExpandedContexts((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const stats = React.useMemo(() => countFileDiffStats(activeHunks), [activeHunks]);
  const diffSize = React.useMemo(() => measureHunksSize(activeHunks), [activeHunks]);
  const rawInputBytes = (oldCode?.length ?? 0) + (newCode?.length ?? 0);
  const isLargeDiff =
    diffSize.lines > LARGE_DIFF_LINES ||
    diffSize.bytes > LARGE_DIFF_BYTES ||
    rawInputBytes > LARGE_DIFF_BYTES;
  const largeDiffKey = `${activeFile.id}::${activeHunks.length}::${diffSize.lines}`;
  const isLargeDiffExpanded = expandedLargeFiles.has(largeDiffKey);
  const { visibleHunks, hiddenLines, hiddenHunks } = React.useMemo(() => {
    if (!isLargeDiff || isLargeDiffExpanded) {
      return { visibleHunks: activeHunks, hiddenLines: 0, hiddenHunks: 0 };
    }
    return sliceVisibleHunks(activeHunks);
  }, [activeHunks, isLargeDiff, isLargeDiffExpanded]);

  const fileStatsById = React.useMemo(() => {
    const map = new Map<string, { adds: number; dels: number }>();
    if (files) {
      for (const f of files) map.set(f.id, countFileDiffStats(f.hunks));
    }
    return map;
  }, [files]);
  const segMapsByHunkKey = React.useMemo(() => {
    const map = new Map<string, Map<number, WordDiffSegment[]>>();
    const pairBudget = { remaining: MAX_INLINE_DIFF_PAIRS };
    for (const hunk of visibleHunks) {
      map.set(`${activeFile.id}::${hunk.id}`, computeInlineDiffMap(hunk.lines, pairBudget));
    }
    return map;
  }, [activeFile.id, visibleHunks]);
  const pendingCount = interactive
    ? activeHunks.filter((h) => getDecision(h) === "pending").length
    : 0;

  return (
    <div data-slot="tone-diff-viewer" className={toneCn("tone-card overflow-hidden", className)}>
      {/* Optional Multi-File Tab Strip */}
      {hasMultiFiles && files && files.length > 1 && (
        <div className="tone-scrollbar overflow-x-auto border-b border-[var(--tone-border)] bg-[var(--tone-bg-recessed)] px-2.5 py-1.5">
          <ToneSegmentedControl<string>
            ariaLabel={labels.changedFiles}
            size="sm"
            value={activeFile.id}
            onChange={selectFile}
            locale={localeProp}
            options={files.map((file) => {
              const fileStats = fileStatsById.get(file.id) ?? { adds: 0, dels: 0 };
              const shortName = file.filename.split("/").pop() ?? file.filename;
              return {
                value: file.id,
                icon: (
                  <ToneFileIcon
                    fileName={shortName}
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0"
                  />
                ),
                label: (
                  <span
                    title={file.filename}
                    style={{ fontFamily: "var(--tone-font-mono)" }}
                    className="inline-flex items-center gap-1.5"
                  >
                    <span className="max-w-[160px] truncate">{shortName}</span>
                    <span className="tone-tabular inline-flex items-center gap-1">
                      <span style={{ color: "var(--tone-success-ink)" }}>+{fileStats.adds}</span>
                      <span style={{ color: "var(--tone-danger-ink)" }}>-{fileStats.dels}</span>
                    </span>
                  </span>
                ),
              };
            })}
          />
        </div>
      )}

      {/* File Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <ToneFileIcon
            fileName={activeFile.filename.split("/").pop() ?? activeFile.filename}
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0"
          />
          <code
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="truncate font-semibold text-[var(--tone-ink)]"
          >
            {activeFile.filename}
          </code>
          {activeFile.language && <ToneBadge tone="neutral">{activeFile.language}</ToneBadge>}
          <span
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="tone-tabular inline-flex shrink-0 items-center gap-1.5"
          >
            <span style={{ color: "var(--tone-success-ink)" }}>+{stats.adds}</span>
            <span style={{ color: "var(--tone-danger-ink)" }}>-{stats.dels}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToneSegmentedControl<"unified" | "split">
            ariaLabel={labels.viewMode}
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: "unified", label: labels.unified },
              { value: "split", label: labels.split },
            ]}
          />
          {interactive && pendingCount > 0 && (
            <ToneButton
              variant="primary"
              size="sm"
              onClick={() => {
                activeHunks.forEach((h) => {
                  if (getDecision(h) === "pending") handleDecision(h.id, "accepted");
                });
                onApplyAll?.();
              }}
            >
              <Check size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{labels.acceptAll}</span>
            </ToneButton>
          )}
        </div>
      </div>

      {/* Hunks */}
      <div className="divide-y divide-[var(--tone-border)]">
        {visibleHunks.map((hunk) => {
          const decision = interactive ? getDecision(hunk) : "pending";
          const hunkKey = `${activeFile.id}::${hunk.id}`;
          const segMap = segMapsByHunkKey.get(hunkKey) ?? new Map<number, WordDiffSegment[]>();
          const unifiedEntries =
            mode === "unified"
              ? buildUnifiedDisplayEntries(hunk.lines, hunkKey, collapseThreshold, expandedContexts)
              : [];
          const splitRows =
            mode === "split"
              ? buildSplitRows(hunk.lines, hunkKey, collapseThreshold, expandedContexts, segMap)
              : [];

          return (
            <div key={hunkKey} className="min-w-0">
              {/* Hunk Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-recessed)] px-3.5 py-1.5">
                <code
                  style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                  className="truncate text-[var(--tone-ink-muted)]"
                >
                  {hunk.header}
                </code>

                {interactive && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    {decision === "pending" ? (
                      <>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          onClick={() => handleDecision(hunk.id, "rejected")}
                        >
                          <X size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          <span>{labels.reject}</span>
                        </ToneButton>
                        <ToneButton
                          variant="primary"
                          size="sm"
                          onClick={() => handleDecision(hunk.id, "accepted")}
                        >
                          <Check size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          <span>{labels.accept}</span>
                        </ToneButton>
                      </>
                    ) : (
                      <div className="inline-flex items-center gap-2">
                        <ToneBadge tone={decision === "accepted" ? "success" : "destructive"}>
                          {decision === "accepted" ? labels.accepted : labels.rejected}
                        </ToneBadge>
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          onClick={() => handleDecision(hunk.id, "pending")}
                        >
                          <RotateCcw size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          <span>{labels.undo}</span>
                        </ToneButton>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Code Lines */}
              <div
                style={{
                  fontFamily: "var(--tone-font-mono)",
                  fontSize: "var(--tone-text-sm)",
                  opacity: decision === "rejected" ? 0.52 : 1,
                }}
                className="tone-scrollbar overflow-x-auto transition-opacity duration-[var(--tone-dur-micro)]"
              >
                {mode === "unified" ? (
                  <div className="min-w-[460px]">
                    {unifiedEntries.map((entry, eIdx) => {
                      if (entry.type === "collapsed") {
                        return (
                          <button
                            key={entry.collapseKey}
                            type="button"
                            onClick={() => expandContextBlock(entry.collapseKey)}
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="tone-focus flex w-full cursor-pointer items-center justify-center gap-1.5 border-y border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1 font-sans text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                          >
                            <UnfoldVertical
                              size={12}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="tone-tabular">{labels.expandHidden(entry.count)}</span>
                          </button>
                        );
                      }

                      const { line, lineIndex } = entry;
                      const isAdd = line.kind === "add";
                      const isDel = line.kind === "del";
                      return (
                        <div
                          key={`${eIdx}-${lineIndex}`}
                          style={{
                            backgroundColor: isAdd
                              ? "var(--tone-success-soft)"
                              : isDel
                                ? "var(--tone-danger-soft)"
                                : "transparent",
                            borderLeft: isAdd
                              ? "2px solid var(--tone-success)"
                              : isDel
                                ? "2px solid var(--tone-danger)"
                                : "2px solid transparent",
                          }}
                          className="grid grid-cols-[40px_40px_18px_minmax(0,1fr)] items-baseline px-2 py-0.5 leading-5"
                        >
                          <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                            {line.oldLine ?? ""}
                          </span>
                          <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                            {line.newLine ?? ""}
                          </span>
                          <span
                            className="font-semibold select-none"
                            style={{
                              color: isAdd
                                ? "var(--tone-success-ink)"
                                : isDel
                                  ? "var(--tone-danger-ink)"
                                  : "var(--tone-ink-faint)",
                            }}
                          >
                            {isAdd ? "+" : isDel ? "-" : " "}
                          </span>
                          <span className="whitespace-pre text-[var(--tone-ink)]">
                            {renderDiffLineContent(line.content, line.kind, segMap.get(lineIndex))}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="min-w-[640px]">
                    {splitRows.map((row, rIdx) => {
                      if (row.type === "collapsed") {
                        return (
                          <button
                            key={row.collapseKey}
                            type="button"
                            onClick={() => expandContextBlock(row.collapseKey)}
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="tone-focus flex w-full cursor-pointer items-center justify-center gap-1.5 border-y border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1 font-sans text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                          >
                            <UnfoldVertical
                              size={12}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="tone-tabular">{labels.expandHidden(row.count)}</span>
                          </button>
                        );
                      }

                      return (
                        <div
                          key={rIdx}
                          className="grid grid-cols-2 divide-x divide-[var(--tone-border-subtle)] leading-5"
                        >
                          {/* Left (Old) */}
                          <div
                            style={{
                              backgroundColor:
                                row.left?.kind === "del"
                                  ? "var(--tone-danger-soft)"
                                  : "transparent",
                            }}
                            className="grid grid-cols-[36px_16px_minmax(0,1fr)] items-baseline px-2 py-0.5"
                          >
                            <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                              {row.left?.oldLine ?? ""}
                            </span>
                            <span
                              className="font-semibold select-none"
                              style={{
                                color:
                                  row.left?.kind === "del"
                                    ? "var(--tone-danger-ink)"
                                    : "var(--tone-ink-faint)",
                              }}
                            >
                              {row.left?.kind === "del" ? "-" : " "}
                            </span>
                            <span className="whitespace-pre text-[var(--tone-ink)]">
                              {row.left
                                ? renderDiffLineContent(
                                    row.left.content,
                                    row.left.kind,
                                    row.leftSegments,
                                  )
                                : ""}
                            </span>
                          </div>

                          {/* Right (New) */}
                          <div
                            style={{
                              backgroundColor:
                                row.right?.kind === "add"
                                  ? "var(--tone-success-soft)"
                                  : "transparent",
                            }}
                            className="grid grid-cols-[36px_16px_minmax(0,1fr)] items-baseline px-2 py-0.5"
                          >
                            <span className="tone-tabular pr-2 text-right text-[var(--tone-ink-faint)] select-none">
                              {row.right?.newLine ?? ""}
                            </span>
                            <span
                              className="font-semibold select-none"
                              style={{
                                color:
                                  row.right?.kind === "add"
                                    ? "var(--tone-success-ink)"
                                    : "var(--tone-ink-faint)",
                              }}
                            >
                              {row.right?.kind === "add" ? "+" : " "}
                            </span>
                            <span className="whitespace-pre text-[var(--tone-ink)]">
                              {row.right
                                ? renderDiffLineContent(
                                    row.right.content,
                                    row.right.kind,
                                    row.rightSegments,
                                  )
                                : ""}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {hiddenLines > 0 && (
          <div
            data-slot="tone-diff-truncated"
            className="flex flex-wrap items-center justify-between gap-2 bg-[var(--tone-bg-subtle)] px-3.5 py-2.5"
          >
            <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {labels.largeDiffNotice(hiddenLines, hiddenHunks)}
            </span>
            <ToneButton
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                triggerToneHaptic("selection");
                triggerToneSound("tick");
                setExpandedLargeFiles((prev) => {
                  const next = new Set(prev);
                  next.add(largeDiffKey);
                  return next;
                });
              }}
            >
              <UnfoldVertical size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{labels.expandRemaining}</span>
            </ToneButton>
          </div>
        )}
      </div>
    </div>
  );
}
