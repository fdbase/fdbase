/**
 * DiffInspectorPane — Full Git workflow `<DiffView>` wired to zero-IPC `gitStatus`/`gitDiff`/
 * `gitStage`/`gitUnstage`/`gitDiscard`/`gitCommit`/`worktreeDiff` (ZC-19):
 * - Working tree vs Staged source toggle
 * - Per-file & batch Stage / Unstage / Discard (Discard confirms via `ToneDialog`, zero native confirm)
 * - IME-safe Commit message input (`ToneInput`) + Commit button
 * - Large-diff guard (`> 2000` lines collapsible warning)
 * - `revealLine?: number` scroll-to-line support via native `DiffViewRef.revealLine`
 * - Preserves Copy Patch (1.8s feedback) & optional Accept/Discard decision footer
 */
import { cleanup, Clipboard, effect, type JSX, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { Button, DiffView, type DiffViewRef } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, typographyPrefs } from "../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../lib/typography";
import {
  FileTypeIcon,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import type { AgentWorkbenchStore, DiffFileEntry } from "./agentState";
import { AGENT_MOTION } from "./motionPresets";

export type DiffSourceMode = "working" | "staged";

export const LARGE_DIFF_LINE_THRESHOLD = 2000;

const diffLayoutItems = (): readonly ToneSegmentedItem<"split" | "unified">[] => [
  { value: "split", label: t("agent.diff.split"), testID: "diff-layout-split" },
  { value: "unified", label: t("agent.diff.unified"), testID: "diff-layout-unified" },
];

function extractFirstPatchPath(patch: string): string | null {
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      const candidate = line.slice("+++ b/".length).trim();
      if (candidate) return candidate;
    }
  }
  return null;
}

function countPatchLines(patch: string): number {
  if (!patch) return 0;
  return patch.split(/\r?\n/).length;
}

function normalizeStatusPaths(
  rawList: readonly (string | { path: string; status?: string })[] | undefined,
  kind: DiffFileEntry["kind"],
  fallbackStatus: string,
): DiffFileEntry[] {
  if (!rawList || rawList.length === 0) return [];
  const seen = new Set<string>();
  const out: DiffFileEntry[] = [];
  for (const raw of rawList) {
    const path = typeof raw === "string" ? raw : raw?.path ?? "";
    const status =
      typeof raw === "object" && raw && typeof raw.status === "string"
        ? raw.status
        : fallbackStatus;
    if (path.trim() && !seen.has(path)) {
      seen.add(path);
      out.push({ path, kind, status });
    }
  }
  return out;
}

async function copyPatchSafe(patch: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(patch);
      return;
    }
    if (typeof Clipboard.write === "function") {
      await Clipboard.write({ text: patch });
    }
  } catch {
    // keep UI feedback intact in headless test runners without OS clipboard
  }
}

export interface DiffInspectorPaneProps {
  store: AgentWorkbenchStore;
  onAcceptDiff?: (patch: string, selectedPath: string | null) => void | Promise<void>;
  onRejectDiff?: (patch: string, selectedPath: string | null) => void | Promise<void>;
  /** 1-based line number on the new side to scroll into view (ZC-19). */
  revealLine?: number | null;
  /** Optional repo-relative file path associated with `revealLine`. */
  revealPath?: string | null;
  /** Monotonic trigger token so repeated jumps to the same line still re-scroll. */
  revealRequestId?: number;
}

export function DiffInspectorPane(props: DiffInspectorPaneProps): JSX.Element {
  const diffSource = signal<DiffSourceMode>("working");
  const copiedPatch = signal(false);
  const confirmingReject = signal(false);
  const submitting = signal<"accept" | "reject" | null>(null);
  const gitActionBusy = signal<"stage" | "unstage" | "discard" | "commit" | null>(null);
  const discardDialogPaths = signal<string[] | null>(null);
  const commitMessage = signal("");
  const largeDiffExpanded = signal(false);

  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let diffViewRef: DiffViewRef | null = null;
  let lastPatchSignature = "";

  cleanup(() => {
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });

  const isEn = () => resolvedLocale() === "en";
  const isWorktreeMode = () => Boolean(props.store.diffThreadId());
  const isGitRepo = () => Boolean(props.store.gitStatus()?.isGitRepo && props.store.repoRoot().trim());
  const hasPatch = () => Boolean(props.store.diffPatch().trim());
  const hasDecisionBar = () => Boolean(props.onAcceptDiff || props.onRejectDiff);
  const patchLineCount = () => countPatchLines(props.store.diffPatch());
  const isLargeDiff = () => patchLineCount() > LARGE_DIFF_LINE_THRESHOLD;

  const stagedFiles = (): DiffFileEntry[] =>
    normalizeStatusPaths(props.store.gitStatus()?.staged, "staged", "S");

  const workingFiles = (): DiffFileEntry[] => {
    const st = props.store.gitStatus();
    if (!st) return [];
    const unstaged = normalizeStatusPaths(st.unstaged, "modified", "M");
    const seen = new Set(unstaged.map((f) => f.path));
    const untracked = normalizeStatusPaths(st.untracked, "untracked", "U").filter(
      (f) => !seen.has(f.path),
    );
    return [...unstaged, ...untracked];
  };

  const activeSourceFiles = (): DiffFileEntry[] => {
    if (isWorktreeMode()) return props.store.diffFiles();
    if (diffSource() === "staged") return stagedFiles();
    const wf = workingFiles();
    return wf.length > 0 ? wf : props.store.diffFiles();
  };

  const diffSourceItems = (): readonly ToneSegmentedItem<DiffSourceMode>[] => {
    const wCount = workingFiles().length;
    const sCount = stagedFiles().length;
    return [
      {
        value: "working",
        label: isEn()
          ? wCount > 0
            ? `Working (${wCount})`
            : "Working"
          : wCount > 0
            ? `工作区 (${wCount})`
            : "工作区",
        testID: "diff-source-working",
      },
      {
        value: "staged",
        label: isEn()
          ? sCount > 0
            ? `Staged (${sCount})`
            : "Staged"
          : sCount > 0
            ? `已暂存 (${sCount})`
            : "已暂存",
        testID: "diff-source-staged",
      },
    ];
  };

  const copyPatchLabel = () => {
    if (copiedPatch()) return isEn() ? "Copied" : "已复制";
    return isEn() ? "Copy Patch" : "复制 Patch";
  };

  // Reset large-diff expansion when switching patch/file unless explicitly requested via revealLine
  effect(() => {
    const patch = props.store.diffPatch();
    const selected = props.store.selectedDiffPath() ?? "";
    const sig = `${selected}:${patch.length}:${patch.slice(0, 64)}`;
    if (sig !== lastPatchSignature) {
      lastPatchSignature = sig;
      largeDiffExpanded.set(false);
    }
  });

  // Honor `revealLine` jump requests (even repeated jumps via `revealRequestId`)
  effect(() => {
    const line = props.revealLine;
    const revealPath = props.revealPath;
    void props.revealRequestId;
    const patch = props.store.diffPatch();
    if (typeof line !== "number" || !Number.isFinite(line) || line < 1 || !patch.trim()) return;
    if (countPatchLines(patch) > LARGE_DIFF_LINE_THRESHOLD && !largeDiffExpanded()) {
      largeDiffExpanded.set(true);
    }
    const targetPath = revealPath?.trim() || props.store.selectedDiffPath() || extractFirstPatchPath(patch);
    const zeroBasedLine = Math.max(0, Math.floor(line) - 1);
    queueMicrotask(() => {
      diffViewRef?.revealLine("new", zeroBasedLine, {
        ...(targetPath ? { path: targetPath } : {}),
        vertical: "center",
        animated: !reduceMotion(),
      });
    });
  });

  const loadForSource = async (
    nextSource: DiffSourceMode = diffSource(),
    filePath: string | null | undefined = props.store.selectedDiffPath(),
  ) => {
    if (isWorktreeMode()) {
      await props.store.loadDiff(props.store.diffThreadId(), filePath ?? null);
      return;
    }
    if (nextSource === "working") {
      await props.store.loadDiff(null, filePath ?? null);
      return;
    }
    const root = props.store.repoRoot().trim();
    if (!root) return;
    props.store.selectedDiffPath.set(filePath ?? null);
    props.store.loadingDiff.set(true);
    try {
      const [st, diff] = await Promise.all([
        nativeBridge.gitStatus(root).catch(() => null),
        nativeBridge.gitDiff(root, {
          staged: true,
          ...(filePath ? { path: filePath } : {}),
        }),
      ]);
      if (st) props.store.gitStatus.set(st);
      props.store.diffPatch.set(diff.patch ?? "");
      props.store.diffStats.set({
        added: diff.stats?.added ?? 0,
        deleted: diff.stats?.deleted ?? 0,
      });
    } catch {
      props.store.diffPatch.set("");
      props.store.diffStats.set({ added: 0, deleted: 0 });
    } finally {
      props.store.loadingDiff.set(false);
    }
  };

  const handleSourceChange = (nextSource: DiffSourceMode) => {
    diffSource.set(nextSource);
    void loadForSource(nextSource, null);
  };

  const handleStage = async (paths?: string[]) => {
    const root = props.store.repoRoot().trim();
    if (!root || gitActionBusy() !== null) return;
    gitActionBusy.set("stage");
    try {
      const updated = await nativeBridge.gitStage(root, paths && paths.length > 0 ? paths : null);
      props.store.gitStatus.set(updated);
      const nextSelected =
        paths && paths.length === 1 && props.store.selectedDiffPath() === paths[0]
          ? null
          : props.store.selectedDiffPath();
      await loadForSource(diffSource(), nextSelected);
      pushToast({
        title:
          paths && paths.length === 1
            ? isEn()
              ? `Staged ${paths[0]}`
              : `已暂存 ${paths[0]}`
            : isEn()
              ? "Staged all changes"
              : "已暂存全部变更",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isEn() ? "Stage failed" : "暂存失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      gitActionBusy.set(null);
    }
  };

  const handleUnstage = async (paths?: string[]) => {
    const root = props.store.repoRoot().trim();
    if (!root || gitActionBusy() !== null) return;
    gitActionBusy.set("unstage");
    try {
      const updated = await nativeBridge.gitUnstage(
        root,
        paths && paths.length > 0 ? paths : null,
      );
      props.store.gitStatus.set(updated);
      const nextSelected =
        paths && paths.length === 1 && props.store.selectedDiffPath() === paths[0]
          ? null
          : props.store.selectedDiffPath();
      await loadForSource(diffSource(), nextSelected);
      pushToast({
        title:
          paths && paths.length === 1
            ? isEn()
              ? `Unstaged ${paths[0]}`
              : `已取消暂存 ${paths[0]}`
            : isEn()
              ? "Unstaged all changes"
              : "已取消暂存全部变更",
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: isEn() ? "Unstage failed" : "取消暂存失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      gitActionBusy.set(null);
    }
  };

  const handleConfirmDiscardPaths = async () => {
    const paths = discardDialogPaths();
    const root = props.store.repoRoot().trim();
    if (!paths || paths.length === 0 || !root || gitActionBusy() !== null) return;
    gitActionBusy.set("discard");
    try {
      const updated = await nativeBridge.gitDiscard(root, paths);
      props.store.gitStatus.set(updated);
      discardDialogPaths.set(null);
      const nextSelected =
        props.store.selectedDiffPath() && paths.includes(props.store.selectedDiffPath()!)
          ? null
          : props.store.selectedDiffPath();
      await loadForSource(diffSource(), nextSelected);
      pushToast({
        title:
          paths.length === 1
            ? isEn()
              ? `Discarded ${paths[0]}`
              : `已丢弃 ${paths[0]} 的修改`
            : isEn()
              ? `Discarded ${paths.length} files`
              : `已丢弃 ${paths.length} 个文件的修改`,
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: isEn() ? "Discard failed" : "丢弃修改失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      gitActionBusy.set(null);
    }
  };

  const handleCommit = async () => {
    const root = props.store.repoRoot().trim();
    const msg = commitMessage().trim();
    if (!root || !msg || stagedFiles().length === 0 || gitActionBusy() !== null) return;
    gitActionBusy.set("commit");
    try {
      const res = await nativeBridge.gitCommit(root, msg);
      commitMessage.set("");
      await loadForSource(diffSource(), null);
      pushToast({
        title: isEn() ? `Committed ${res.shortSha}` : `已提交 ${res.shortSha}`,
        description: res.subject,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isEn() ? "Commit failed" : "提交失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      gitActionBusy.set(null);
    }
  };

  const handleCopyPatch = async () => {
    const patch = props.store.diffPatch();
    if (!patch.trim()) return;
    await copyPatchSafe(patch);
    copiedPatch.set(true);
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copiedPatch.set(false);
      copyTimer = null;
    }, 1800);
  };

  const handleAccept = async () => {
    if (!props.onAcceptDiff || submitting() !== null) return;
    confirmingReject.set(false);
    submitting.set("accept");
    try {
      await Promise.resolve(
        props.onAcceptDiff(props.store.diffPatch(), props.store.selectedDiffPath()),
      );
    } finally {
      submitting.set(null);
    }
  };

  const handleConfirmReject = async () => {
    if (!props.onRejectDiff || submitting() !== null) return;
    submitting.set("reject");
    try {
      await Promise.resolve(
        props.onRejectDiff(props.store.diffPatch(), props.store.selectedDiffPath()),
      );
      confirmingReject.set(false);
    } finally {
      submitting.set(null);
    }
  };

  const pickAndTrustWorkspace = async () => {
    try {
      const picked = await FileDialog.openFolder();
      if (!picked) return;
      await nativeBridge.trustGrant(picked, "standard");
      props.store.repoRoot.set(picked);
      if (!props.store.terminalCwd()) props.store.terminalCwd.set(picked);
      await Promise.all([props.store.loadWorktrees(), props.store.loadDiff(null, null)]);
    } catch (err) {
      pushToast({
        title: t("agent.diff.pickDirFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const selectedPath = () => props.store.selectedDiffPath();
  const canCommit = () =>
    Boolean(commitMessage().trim()) && stagedFiles().length > 0 && gitActionBusy() === null;

  const discardDialogDescription = () => {
    const paths = discardDialogPaths() ?? [];
    if (paths.length === 1) {
      return isEn()
        ? `Permanently discard uncommitted edits to "${paths[0]}"? This cannot be undone.`
        : `确定永久丢弃「${paths[0]}」的未提交修改？此操作不可撤销。`;
    }
    return isEn()
      ? `Permanently discard uncommitted edits across ${paths.length} files? This cannot be undone.`
      : `确定永久丢弃 ${paths.length} 个文件的未提交修改？此操作不可撤销。`;
  };

  return (
    <View class="flex-1 bg-background flex-col min-h-0">
      {/* Top Bar: Branch + Stats + Copy + Split/Unified + Refresh */}
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2 flex-wrap">
        <View class="flex-row items-center gap-2 min-w-0">
          <If when={Boolean(props.store.gitStatus()?.branch)}>
            <Text class="text-xs font-mono text-ink-secondary truncate">
              {props.store.gitStatus()?.branch}
            </Text>
          </If>
          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
            +{props.store.diffStats().added} -{props.store.diffStats().deleted}
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <Button
            testID="diff-copy-patch-btn"
            disabled={!hasPatch()}
            accessibilityLabel={copyPatchLabel()}
            style={AGENT_MOTION.press}
            onPress={() => void handleCopyPatch()}
            class="px-2 py-1 rounded-md bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1"
          >
            <ToneIcon
              name={copiedPatch() ? "check" : "copy"}
              size={12}
              class={copiedPatch() ? "tint-added shrink-0" : "tint-ink-secondary shrink-0"}
            />
            <Text
              class={`text-xs ${copiedPatch() ? "text-added font-medium" : "text-ink-secondary"}`}
            >
              {copyPatchLabel()}
            </Text>
          </Button>
          <ToneSegmented
            items={diffLayoutItems()}
            value={props.store.diffLayout}
            accessibilityLabel={t("agent.diff.layoutA11y")}
            onChange={(layout) => props.store.diffLayout.set(layout)}
          />
          <Button
            testID="diff-refresh-btn"
            disabled={props.store.loadingDiff()}
            style={AGENT_MOTION.press}
            onPress={() => void loadForSource()}
            class="px-2.5 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98]"
          >
            <Text class="text-xs text-foreground">{t("common.refresh")}</Text>
          </Button>
        </View>
      </View>

      {/* Git Source Toggle (Working Tree vs Staged) + Batch Actions */}
      <If when={isGitRepo() && !isWorktreeMode()}>
        <View
          testID="diff-git-toolbar"
          class="px-3 py-1.5 border-b border-border bg-surface flex-row items-center justify-between gap-2 flex-wrap"
        >
          <ToneSegmented
            items={diffSourceItems()}
            value={diffSource}
            accessibilityLabel={isEn() ? "Diff source" : "差异来源"}
            onChange={(mode) => handleSourceChange(mode)}
          />

          <View class="flex-row items-center gap-1.5 shrink-0">
            <If when={diffSource() === "working" && workingFiles().length > 0}>
              <Button
                testID="diff-stage-all-btn"
                disabled={gitActionBusy() !== null}
                style={AGENT_MOTION.press}
                onPress={() => void handleStage()}
                class="px-2 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1"
              >
                <ToneIcon name="plus" size={12} class="tint-foreground shrink-0" />
                <Text class="text-xs text-foreground">
                  {isEn() ? "Stage all" : "全部暂存"}
                </Text>
              </Button>
              <Button
                testID="diff-discard-all-btn"
                disabled={gitActionBusy() !== null}
                style={AGENT_MOTION.press}
                onPress={() => discardDialogPaths.set(workingFiles().map((f) => f.path))}
                class="px-2 py-1 rounded-md bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1"
              >
                <ToneIcon name="rotate-ccw" size={12} class="tint-destructive shrink-0" />
                <Text class="text-xs text-destructive">
                  {isEn() ? "Discard all" : "全部丢弃"}
                </Text>
              </Button>
            </If>

            <If when={diffSource() === "staged" && stagedFiles().length > 0}>
              <Button
                testID="diff-unstage-all-btn"
                disabled={gitActionBusy() !== null}
                style={AGENT_MOTION.press}
                onPress={() => void handleUnstage()}
                class="px-2 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1"
              >
                <ToneIcon name="minus" size={12} class="tint-foreground shrink-0" />
                <Text class="text-xs text-foreground">
                  {isEn() ? "Unstage all" : "全部取消暂存"}
                </Text>
              </Button>
            </If>
          </View>
        </View>
      </If>

      {/* Changed-Files Strip with per-file select + per-file Stage/Unstage/Discard */}
      <If when={activeSourceFiles().length > 0}>
        <View class="border-b border-border bg-surface">
          <Scroll horizontal={true} contentClass="px-3 py-1.5 flex-row items-center gap-1.5">
            <Button
              selected={selectedPath() === null}
              style={AGENT_MOTION.hover}
              onPress={() => void loadForSource(diffSource(), null)}
              class={`px-2 py-0.5 rounded-md ${selectedPath() === null ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
            >
              <Text class="text-xs font-medium text-foreground">{t("agent.diff.allChanges")}</Text>
            </Button>
            <Each of={activeSourceFiles()} key={(f) => `${diffSource()}:${f.path}`}>
              {(file) => {
                const isSelected = () => selectedPath() === file().path;
                const badgeChar = () =>
                  file().status ||
                  (file().kind === "staged" ? "S" : file().kind === "untracked" ? "U" : "M");
                return (
                  <View class="flex-row items-center gap-0.5">
                    <Button
                      selected={isSelected()}
                      style={AGENT_MOTION.hover}
                      onPress={() => void loadForSource(diffSource(), file().path)}
                      class={`px-2 py-0.5 rounded-md flex-row items-center gap-1.5 ${isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
                    >
                      <FileTypeIcon name={file().path} size={13} />
                      <Text class="text-xs font-mono text-ink-tertiary">{badgeChar()}</Text>
                      <Text class="text-xs font-mono text-foreground">{file().path}</Text>
                    </Button>
                    <If when={isGitRepo() && !isWorktreeMode() && diffSource() === "working"}>
                      <Button
                        testID={`diff-stage-file-${file().path}`}
                        disabled={gitActionBusy() !== null}
                        accessibilityLabel={
                          isEn() ? `Stage ${file().path}` : `暂存 ${file().path}`
                        }
                        style={AGENT_MOTION.press}
                        onPress={() => void handleStage([file().path])}
                        class="w-6 h-6 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.95]"
                      >
                        <ToneIcon name="plus" size={12} class="tint-ink-secondary" />
                      </Button>
                      <Button
                        testID={`diff-discard-file-${file().path}`}
                        disabled={gitActionBusy() !== null}
                        accessibilityLabel={
                          isEn() ? `Discard ${file().path}` : `丢弃 ${file().path}`
                        }
                        style={AGENT_MOTION.press}
                        onPress={() => discardDialogPaths.set([file().path])}
                        class="w-6 h-6 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.95]"
                      >
                        <ToneIcon name="rotate-ccw" size={12} class="tint-destructive" />
                      </Button>
                    </If>
                    <If when={isGitRepo() && !isWorktreeMode() && diffSource() === "staged"}>
                      <Button
                        testID={`diff-unstage-file-${file().path}`}
                        disabled={gitActionBusy() !== null}
                        accessibilityLabel={
                          isEn() ? `Unstage ${file().path}` : `取消暂存 ${file().path}`
                        }
                        style={AGENT_MOTION.press}
                        onPress={() => void handleUnstage([file().path])}
                        class="w-6 h-6 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.95]"
                      >
                        <ToneIcon name="minus" size={12} class="tint-ink-secondary" />
                      </Button>
                    </If>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </If>

      {/* Main Diff Content with Large-Diff Guard (> 2000 lines) */}
      <View class="flex-1 min-h-0 flex-col">
        <If
          when={hasPatch()}
          else={
            <If
              when={Boolean(props.store.repoRoot().trim())}
              else={
                <ToneEmpty
                  title={t("agent.diff.pickDirPrompt")}
                  actionLabel={t("agent.diff.pickDir")}
                  onAction={() => void pickAndTrustWorkspace()}
                />
              }
            >
              <ToneEmpty
                title={
                  diffSource() === "staged"
                    ? isEn()
                      ? "No staged changes"
                      : "暂无已暂存的变更"
                    : t("agent.diff.noChanges")
                }
                actionLabel={t("agent.diff.refresh")}
                onAction={() => void loadForSource()}
              />
            </If>
          }
        >
          <If
            when={!isLargeDiff() || largeDiffExpanded()}
            else={
              <View
                testID="diff-large-guard"
                class="flex-1 items-center justify-center p-6 gap-3 bg-background"
              >
                <ToneIcon name="alert-circle" size={18} class="tint-ink-secondary" />
                <Text class="text-sm font-medium text-foreground text-center">
                  {isEn()
                    ? `Large diff (${patchLineCount()} lines)`
                    : `大型差异（共 ${patchLineCount()} 行）`}
                </Text>
                <Text class="text-xs text-ink-secondary text-center max-w-[320px] tabular-nums">
                  {isEn()
                    ? `Collapsed automatically above ${LARGE_DIFF_LINE_THRESHOLD} lines to keep scrolling smooth.`
                    : `超过 ${LARGE_DIFF_LINE_THRESHOLD} 行已自动折叠以保持流畅滚动，可按需展开。`}
                </Text>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  testID="diff-large-expand-btn"
                  label={isEn() ? "Expand full diff" : "展开完整差异"}
                  onPress={() => largeDiffExpanded.set(true)}
                />
              </View>
            }
          >
            <If when={isLargeDiff() && largeDiffExpanded()}>
              <View
                testID="diff-large-expanded-bar"
                class="px-3 py-1.5 border-b border-border bg-surface flex-row items-center justify-between gap-2 shrink-0"
              >
                <Text class="text-xs text-ink-secondary tabular-nums">
                  {isEn()
                    ? `Showing large diff (${patchLineCount()} lines)`
                    : `正在显示大型差异（${patchLineCount()} 行）`}
                </Text>
                <Button
                  testID="diff-large-collapse-btn"
                  style={AGENT_MOTION.press}
                  onPress={() => largeDiffExpanded.set(false)}
                  class="px-2 py-0.5 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98]"
                >
                  <Text class="text-xs text-foreground">{isEn() ? "Collapse" : "收起"}</Text>
                </Button>
              </View>
            </If>
            <DiffView
              ref={(node) => {
                diffViewRef = node;
              }}
              patch={props.store.diffPatch()}
              layout={props.store.diffLayout()}
              inline="wordAlt"
              lineNumbers={true}
              background={true}
              fontSize={typographyPrefs().codeFontSize}
              lineHeight={resolveDiffLineHeight(typographyPrefs())}
              fontFamily={resolveMonoFontFamily(typographyPrefs().monoFamily)}
              class="flex-1"
            />
          </If>
        </If>
      </View>

      {/* IME-Safe Commit Bar (shown when staged changes exist or in staged tab) */}
      <If when={isGitRepo() && !isWorktreeMode() && (stagedFiles().length > 0 || diffSource() === "staged")}>
        <View
          testID="diff-commit-bar"
          class="px-3 py-2 border-t border-border bg-surface flex-row items-center gap-2 shrink-0"
        >
          <ToneInput
            value={commitMessage()}
            placeholder={isEn() ? "Commit message…" : "输入提交说明…"}
            accessibilityLabel={isEn() ? "Commit message" : "提交说明"}
            testID="diff-commit-input"
            class="flex-1"
            onChange={(v) => commitMessage.set(v)}
            onSubmit={() => void handleCommit()}
          />
          <ToneButton
            variant="primary"
            size="sm"
            testID="diff-commit-btn"
            busy={gitActionBusy() === "commit"}
            disabled={!canCommit()}
            label={
              isEn()
                ? `Commit (${stagedFiles().length})`
                : `提交 (${stagedFiles().length})`
            }
            onPress={() => void handleCommit()}
          />
        </View>
      </If>

      {/* Optional Accept / Discard decision footer + inline irreversible confirmation strip */}
      <If when={hasPatch() && hasDecisionBar()}>
        <View testID="diff-decision-footer" class="border-t border-border bg-surface shrink-0">
          <If
            when={confirmingReject()}
            else={
              <View
                testID="diff-decision-bar"
                class="px-3 py-2 flex-row items-center justify-between gap-2"
              >
                <Text class="text-xs font-mono text-ink-tertiary tabular-nums truncate">
                  {props.store.selectedDiffPath() ??
                    `+${props.store.diffStats().added} -${props.store.diffStats().deleted}`}
                </Text>
                <View class="flex-row items-center gap-2 shrink-0">
                  <If when={Boolean(props.onRejectDiff)}>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      testID="diff-reject-btn"
                      disabled={submitting() !== null}
                      label={isEn() ? "Discard changes" : "撤销变更"}
                      onPress={() => confirmingReject.set(true)}
                    />
                  </If>
                  <If when={Boolean(props.onAcceptDiff)}>
                    <ToneButton
                      variant="primary"
                      size="sm"
                      testID="diff-accept-btn"
                      busy={submitting() === "accept"}
                      disabled={submitting() !== null}
                      label={isEn() ? "Accept changes" : "采纳变更"}
                      onPress={() => void handleAccept()}
                    />
                  </If>
                </View>
              </View>
            }
          >
            <View testID="diff-reject-confirm-bar" class="px-3 py-2.5 bg-panel gap-2">
              <View class="flex-row items-center gap-2">
                <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
                <Text class="text-xs text-destructive flex-1">
                  {isEn()
                    ? "Discarding changes permanently reverts uncommitted workspace edits and cannot be undone."
                    : "撤销变更将永久丢弃当前未提交的工作区修改，且无法恢复。"}
                </Text>
              </View>
              <View class="flex-row items-center justify-end gap-2">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  testID="diff-reject-cancel-btn"
                  disabled={submitting() !== null}
                  label={isEn() ? "Cancel" : "取消"}
                  onPress={() => confirmingReject.set(false)}
                />
                <ToneButton
                  variant="danger"
                  size="sm"
                  testID="diff-reject-confirm-btn"
                  busy={submitting() === "reject"}
                  disabled={submitting() !== null}
                  label={isEn() ? "Confirm discard" : "确认撤销"}
                  onPress={() => void handleConfirmReject()}
                />
              </View>
            </View>
          </If>
        </View>
      </If>

      {/* Irreversible Git Discard Confirmation Dialog (ToneDialog, zero native confirm) */}
      <ToneDialog
        open={Boolean(discardDialogPaths()?.length)}
        role="alertdialog"
        testID="diff-discard-dialog"
        title={isEn() ? "Discard uncommitted changes?" : "确认丢弃未提交修改？"}
        description={discardDialogDescription()}
        onClose={() => {
          if (gitActionBusy() === null) discardDialogPaths.set(null);
        }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              size="sm"
              testID="diff-discard-cancel-btn"
              disabled={gitActionBusy() !== null}
              label={isEn() ? "Cancel" : "取消"}
              onPress={() => discardDialogPaths.set(null)}
            />
            <ToneButton
              variant="danger"
              size="sm"
              testID="diff-discard-confirm-btn"
              busy={gitActionBusy() === "discard"}
              disabled={gitActionBusy() !== null}
              label={isEn() ? "Confirm discard" : "确认丢弃"}
              onPress={() => void handleConfirmDiscardPaths()}
            />
          </>
        }
      />
    </View>
  );
}
