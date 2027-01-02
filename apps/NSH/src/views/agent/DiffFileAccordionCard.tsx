/**
 * DiffFileAccordionCard — ZCode-grade vertical file accordion row + inline `<DiffView>`
 * with pure unified-diff parser (`splitUnifiedDiffByFile`), per-file `+A -D` `tabular-nums`
 * stats, quick Stage/Unstage/Discard icon buttons, and large-diff guard (`<= 400L`).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, DiffView } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../lib/typography";
import { FileTypeIcon, ToneEmpty, ToneIcon, ToneTooltip } from "../../ui";
import type { DiffFileEntry } from "./agentTypes";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export const LARGE_DIFF_CHAR_THRESHOLD = 180_000;

export interface DiffFilePatchSlice {
  path: string;
  patch: string;
  added: number;
  deleted: number;
}

/** Splits a file path into `{ fileName, dirPath }` for quiet monochrome display. */
export function splitFilePath(relPath: string): { fileName: string; dirPath: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { fileName: norm, dirPath: "" };
  return { fileName: norm.slice(idx + 1), dirPath: norm.slice(0, idx) };
}

/** Counts added/deleted lines in a unified diff snippet (excluding `+++`/`---` headers). */
export function countPatchLineStats(patch: string): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
  }
  return { added, deleted };
}

function extractDiffHeaderPath(headerLine: string): string {
  const quoted = /^diff --git "a\/(.+?)" "b\/(.+?)"/.exec(headerLine);
  if (quoted) return quoted[2];
  const plain = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine);
  if (plain) return plain[2];
  return headerLine.slice("diff --git ".length).trim();
}

/**
 * Splits a multi-file unified git diff into per-file slices keyed by repo-relative path.
 */
export function splitUnifiedDiffByFile(patch: string): Map<string, DiffFilePatchSlice> {
  const map = new Map<string, DiffFilePatchSlice>();
  const trimmed = patch.trim();
  if (!trimmed) return map;

  const lines = patch.split(/\r?\n/);
  let currentPath: string | null = null;
  let bucket: string[] = [];

  const flush = () => {
    if (!currentPath || bucket.length === 0) return;
    const text = bucket.join("\n").trimEnd();
    const stats = countPatchLineStats(text);
    const existing = map.get(currentPath);
    if (existing) {
      map.set(currentPath, {
        path: currentPath,
        patch: `${existing.patch}\n${text}`,
        added: existing.added + stats.added,
        deleted: existing.deleted + stats.deleted,
      });
    } else {
      map.set(currentPath, { path: currentPath, patch: text, ...stats });
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      currentPath = extractDiffHeaderPath(line);
      bucket = [line];
    } else if (currentPath !== null) {
      bucket.push(line);
    }
  }
  flush();

  // Fallback for single-file diffs without `diff --git` prefix (e.g. `--- a/foo` / `+++ b/foo`)
  if (map.size === 0) {
    const plusMatch = /^\+\+\+\s+(?:b\/)?(.+)$/m.exec(trimmed);
    const fallbackPath = plusMatch ? plusMatch[1].trim() : "";
    if (fallbackPath && fallbackPath !== "/dev/null") {
      const stats = countPatchLineStats(trimmed);
      map.set(fallbackPath, { path: fallbackPath, patch: trimmed, ...stats });
    }
  }
  return map;
}

export function diffFileKey(file: DiffFileEntry): string {
  return `${file.kind}:${file.path}`;
}

export function filterDiffFilesBySource(
  files: readonly DiffFileEntry[],
  filter: "all" | "unstaged" | "staged" | "untracked" | "turn",
  turnPaths: ReadonlySet<string>,
): DiffFileEntry[] {
  if (filter === "unstaged") return files.filter((f) => f.kind === "modified");
  if (filter === "staged") return files.filter((f) => f.kind === "staged");
  if (filter === "untracked") return files.filter((f) => f.kind === "untracked");
  if (filter === "turn") return turnPaths.size > 0 ? files.filter((f) => turnPaths.has(f.path)) : [...files];
  return [...files];
}

export function statusBadgeMeta(file: DiffFileEntry): { char: string; className: string } {
  if (file.kind === "staged") return { char: "S", className: "text-added" };
  if (file.kind === "untracked") return { char: "U", className: "text-ink-tertiary" };
  return { char: file.status || "M", className: "text-attention" };
}

export interface DiffFileAccordionCardProps {
  file: DiffFileEntry;
  expanded: boolean;
  loadingPatch?: boolean;
  patch: string;
  added: number;
  deleted: number;
  layout: "split" | "unified";
  onToggleExpand: () => void;
  onStage?: () => void;
  onUnstage?: () => void;
  onDiscard?: () => void;
}

export function DiffFileAccordionCard(props: DiffFileAccordionCardProps): JSX.Element {
  const expandLarge = signal(false);
  const isEn = () => resolvedLocale() === "en";
  const parts = () => splitFilePath(props.file.path);
  const badge = () => statusBadgeMeta(props.file);
  const hasStats = () => props.added > 0 || props.deleted > 0;
  const isLarge = () => props.patch.length > LARGE_DIFF_CHAR_THRESHOLD && !expandLarge();

  const estimatedHeight = () => {
    const lines = Math.max(4, props.patch.split(/\r?\n/).length);
    return Math.min(420, Math.max(120, lines * 21 + 28));
  };

  const kindLabel = () => {
    if (props.file.kind === "staged") return isEn() ? "staged" : "已暂存";
    if (props.file.kind === "untracked") return isEn() ? "untracked" : "未跟踪";
    return isEn() ? "unstaged" : "未暂存";
  };

  return (
    <View
      testID={`diff-file-accordion-${props.file.kind}-${props.file.path}`}
      class="border-b border-border bg-background"
    >
      {/* Crisp 34px File Header Row */}
      <View class="min-h-[34px] px-2.5 py-1 flex-row items-center gap-1.5 bg-surface hover:bg-tint-field">
        <Button
          testID={`diff-file-chip-${props.file.kind}-${props.file.path}`}
          accessibilityLabel={`${props.file.path} (${kindLabel()})`}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={props.onToggleExpand}
          class="flex-1 min-w-0 flex-row items-center gap-1.5 py-0.5 bg-transparent"
        >
          <ToneIcon
            name={props.expanded ? "chevron-down" : "chevron-right"}
            size={12}
            class="tint-ink-tertiary shrink-0"
          />
          <FileTypeIcon name={props.file.path} size={13} />
          <Text class="text-base font-mono font-medium text-foreground truncate shrink-0 max-w-[220px]">
            {parts().fileName}
          </Text>
          <If when={parts().dirPath.length > 0}>
            <Text class="text-sm font-mono text-ink-tertiary truncate min-w-0 flex-1">
              {parts().dirPath}
            </Text>
          </If>
        </Button>

        {/* Right: Status badge, +A -D stats, and quick Stage / Unstage / Discard icon buttons */}
        <View class="flex-row items-center gap-1.5 shrink-0">
          <Text class={`text-xs font-mono font-medium shrink-0 ${badge().className}`}>
            {badge().char}
          </Text>
          <If when={hasStats()}>
            <View class="flex-row items-center gap-1 shrink-0">
              <If when={props.added > 0}>
                <Text class="text-xs font-mono text-added tabular-nums">
                  {`+${props.added}`}
                </Text>
              </If>
              <If when={props.deleted > 0}>
                <Text class="text-xs font-mono text-destructive tabular-nums">
                  {`-${props.deleted}`}
                </Text>
              </If>
            </View>
          </If>

          <If when={props.file.kind !== "staged" && Boolean(props.onStage)}>
            <Button
              testID={`diff-row-stage-${props.file.kind}-${props.file.path}`}
              accessibilityLabel={t("agent.diff.stage")}
              tooltip={<ToneTooltip label={t("agent.diff.stage")} placement="top" />}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onStage?.()}
              class="h-6 w-6 rounded-[6px] items-center justify-center hover:bg-tint-strong active:scale-[0.96]"
            >
              <ToneIcon name="plus" size={12} class="tint-ink-secondary" />
            </Button>
          </If>

          <If when={props.file.kind === "staged" && Boolean(props.onUnstage)}>
            <Button
              testID={`diff-row-unstage-${props.file.kind}-${props.file.path}`}
              accessibilityLabel={t("agent.diff.unstage")}
              tooltip={<ToneTooltip label={t("agent.diff.unstage")} placement="top" />}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onUnstage?.()}
              class="h-6 w-6 rounded-[6px] items-center justify-center hover:bg-tint-strong active:scale-[0.96]"
            >
              <ToneIcon name="minus" size={12} class="tint-ink-secondary" />
            </Button>
          </If>

          <If when={props.file.kind !== "staged" && Boolean(props.onDiscard)}>
            <Button
              testID={`diff-row-discard-${props.file.kind}-${props.file.path}`}
              accessibilityLabel={t("agent.diff.discard")}
              tooltip={<ToneTooltip label={t("agent.diff.discard")} placement="top" />}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onDiscard?.()}
              class="h-6 w-6 rounded-[6px] items-center justify-center hover:bg-tint-strong active:scale-[0.96]"
            >
              <ToneIcon name="rotate-ccw" size={12} class="tint-ink-secondary" />
            </Button>
          </If>
        </View>
      </View>

      {/* Collapsible Inline Diff Body */}
      <If when={props.expanded}>
        <View
          testID={`diff-file-body-${props.file.kind}-${props.file.path}`}
          class="bg-background border-t border-border"
        >
          <If
            when={!props.loadingPatch}
            else={
              <View class="px-3 py-4 items-center justify-center">
                <Text class="text-sm text-ink-tertiary">
                  {isEn() ? "Loading file diff…" : "正在加载文件差异…"}
                </Text>
              </View>
            }
          >
            <If
              when={Boolean(props.patch.trim())}
              else={
                <View class="px-3 py-4 items-center justify-center">
                  <Text class="text-sm text-ink-tertiary">
                    {props.file.kind === "untracked"
                      ? isEn()
                        ? "New untracked file (stage to include in diff)"
                        : "新增未跟踪文件（暂存后可预览完整差异）"
                      : isEn()
                        ? "No textual diff available for this file"
                        : "此文件暂无可展示的文本差异"}
                  </Text>
                </View>
              }
            >
              <If
                when={!isLarge()}
                else={
                  <View class="py-4">
                    <ToneEmpty
                      title={t("agent.code.expand")}
                      actionLabel={t("agent.code.expand")}
                      onAction={() => expandLarge.set(true)}
                    />
                  </View>
                }
              >
                <View style={{ height: estimatedHeight() }} class="w-full">
                  <DiffView
                    patch={props.patch}
                    language={props.file.path}
                    layout={props.layout}
                    inline="wordAlt"
                    lineNumbers={true}
                    background={true}
                    fontSize={typographyPrefs().codeFontSize}
                    lineHeight={resolveDiffLineHeight(typographyPrefs())}
                    fontFamily={resolveMonoFontFamily(typographyPrefs().monoFamily)}
                    class="w-full h-full"
                  />
                </View>
              </If>
            </If>
          </If>
        </View>
      </If>
    </View>
  );
}
