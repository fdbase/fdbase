/**
 * BotHarnessRichBlocks — Local compute-node `harness_status` banner and collapsible `diff_patch`
 * diff viewer extracted from `MessageRichBlocks.tsx` to keep view files lean (`<= 600L`).
 */
import { cleanup, Clipboard, type JSX, signal, Text, View } from "nsh";
import { Button, DiffView } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../lib/typography";
import { ToneBadge, ToneIcon, type ToneIconName } from "../../ui";
import { AGENT_MOTION, G2, resolveMotionStyle } from "../agent/motionPresets";
import type { HarnessStatusBlockData } from "./messageRichParser";

export interface NodeDiffPatchItem {
  path: string;
  diff: string;
  language?: string | null;
  worktreeId?: string | null;
  added: number;
  deleted: number;
}

export const DIFF_PATCH_LANGS = new Set(["diff_patch", "node_run_task", "diff", "patch"]);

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
            typeof rawPath === "string" && rawPath.trim() ? rawPath.trim() : "patch.diff";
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

function normalizePatchForDiffView(path: string, rawDiff: string): string {
  const trimmed = rawDiff.trim();
  if (!trimmed) return "";
  if (/^---\s+/m.test(trimmed) && /^\+\+\+\s+/m.test(trimmed)) {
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
  defaultExpanded?: boolean;
  testID?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded));
  const layoutMode = signal<"unified" | "split">("unified");
  const copiedPath = signal<string | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });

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
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyTimer = null;
      if (copiedPath() === patch.path) copiedPath.set(null);
    }, 1800);
  };

  return (
    <View testID={props.testID} class="gap-1.5 w-full">
      <Button
        testID={props.testID ? `${props.testID}-toggle` : undefined}
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => expanded.update((v) => !v)}
        class="w-full px-3 py-2 rounded-[10px] bg-tint-field hover:bg-tint-strong flex-row items-center justify-between gap-2"
      >
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <ToneIcon name="git-branch" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-base font-medium text-foreground truncate">{headline()}</Text>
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
              <Text class="text-sm text-ink-secondary flex-1 truncate">{props.summary ?? ""}</Text>
            </If>
            <Button
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => layoutMode.update((m) => (m === "unified" ? "split" : "unified"))}
              class="min-h-7 px-2.5 py-0.5 rounded-sm bg-surface hover:bg-tint-field shrink-0 items-center justify-center"
            >
              <Text class="text-sm text-ink-secondary">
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
                    <Text class="text-sm font-mono font-medium text-foreground truncate flex-1">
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
                        class="px-2 py-1 rounded-[6px] hover:bg-tint-field"
                      >
                        <Text
                          class={`text-sm ${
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
            <Text class="text-xs font-mono text-ink-tertiary">{props.status.harness ?? ""}</Text>
          </If>
        </View>
        <Text class="text-sm text-ink-secondary leading-relaxed">{props.status.message}</Text>
      </View>
    </View>
  );
}
