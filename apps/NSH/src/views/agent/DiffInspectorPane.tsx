/**
 * DiffInspectorPane — ZCode-grade Git Diff Review with strict Empty-State Purification:
 * - Zero dead chrome when `repoRoot` is empty or working tree is clean (no `+0 -0`,
 *   no disabled Copy Patch, no `[分栏|统一]` bar, no secondary toolbars — only calm `ToneEmpty`).
 * - Compact top repo bar (Git repos only): branch chip, `+A -D` stats, and `Commit / Stage` popover.
 * - Compact source filter bar (`全部变更` / `本轮变更` / `未暂存` / `已暂存` / `未跟踪`) +
 *   Split/Unified switch + Copy Patch (1.8s feedback) + Refresh.
 * - Vertical accordion file list (`DiffFileAccordionCard`) with lazy per-file inline `<DiffView>`,
 *   large-diff guard, and preserved Accept/Discard decision footer + irreversible confirm dialog.
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, View } from "nsh";
import { DiffView } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, typographyPrefs } from "../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../lib/typography";
import { ToneButton, ToneDialog, ToneEmpty } from "../../ui";
import type { AgentWorkbenchStore, DiffFileEntry } from "./agentState";
import {
  countPatchLineStats,
  DiffFileAccordionCard,
  diffFileKey,
  filterDiffFilesBySource,
  LARGE_DIFF_CHAR_THRESHOLD,
  splitUnifiedDiffByFile,
} from "./DiffFileAccordionCard";
import {
  buildSourceFilterTabs,
  copyPatchSafe,
  DiffDecisionFooter,
  DiffFilterBar,
  DiffRepoBar,
  type DiffSourceFilter,
  resolveAcceptButtonLabel,
} from "./DiffInspectorChrome";

export type { DiffSourceFilter } from "./DiffInspectorChrome";

export interface DiffInspectorPaneProps {
  store: AgentWorkbenchStore;
  onAcceptDiff?: (patch: string, selectedPath: string | null) => void | Promise<void>;
  onRejectDiff?: (patch: string, selectedPath: string | null) => void | Promise<void>;
}

export function DiffInspectorPane(props: DiffInspectorPaneProps): JSX.Element {
  const sourceFilter = signal<DiffSourceFilter>("all");
  const gitActionsOpen = signal(false);
  const commitMsg = signal("");
  const committing = signal(false);
  const discardTarget = signal<DiffFileEntry | null>(null);
  const discardAllPending = signal(false);
  const expandLargeDiff = signal(false);
  const copiedPatch = signal(false);
  const confirmingReject = signal(false);
  const submitting = signal<"accept" | "reject" | null>(null);
  const expandedKeys = signal<Record<string, boolean>>({});
  const filePatchCache = signal<Record<string, string>>({});
  const loadingFileKeys = signal<Record<string, boolean>>({});
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (copyTimer !== null) { clearTimeout(copyTimer); copyTimer = null; }
  });

  const isEn = () => resolvedLocale() === "en";
  const hasRepoRoot = () => Boolean(props.store.repoRoot().trim());
  const hasPatch = () => Boolean(props.store.diffPatch().trim());
  const isEmptyState = computed(
    () => !hasRepoRoot() || (props.store.diffFiles().length === 0 && !hasPatch()),
  );
  const hasDecisionBar = () => Boolean(props.onAcceptDiff || props.onRejectDiff);
  const isGitRepoBound = () => Boolean(props.store.gitStatus()?.isGitRepo);
  const stagedFiles = computed(() => props.store.diffFiles().filter((f) => f.kind === "staged"));
  const unstagedFiles = computed(() => props.store.diffFiles().filter((f) => f.kind === "modified"));
  const untrackedFiles = computed(() => props.store.diffFiles().filter((f) => f.kind === "untracked"));
  const turnChangedPaths = computed<Set<string>>(() => {
    const paths = new Set<string>();
    for (const cp of Object.values(props.store.turnCheckpoints())) {
      for (const f of cp.files) paths.add(f.path);
    }
    return paths;
  });
  const hasTurnSource = computed(() => Boolean(props.store.diffThreadId()) || turnChangedPaths().size > 0);
  const parsedPatchMap = computed(() => splitUnifiedDiffByFile(props.store.diffPatch()));
  const filteredFiles = computed<DiffFileEntry[]>(() =>
    filterDiffFilesBySource(props.store.diffFiles(), sourceFilter(), turnChangedPaths()),
  );

  // Auto-expand when externally targeted via `selectedDiffPath` (e.g., AssetPreviewPane -> Open in Diff)
  effect(() => {
    const selPath = props.store.selectedDiffPath();
    const selKind = props.store.selectedDiffKind();
    const files = props.store.diffFiles();
    if (!selPath) return;
    const match =
      (selKind ? files.find((f) => f.path === selPath && f.kind === selKind) : null) ??
      files.find((f) => f.path === selPath);
    if (match) {
      const key = diffFileKey(match);
      queueMicrotask(() => {
        if (!expandedKeys()[key]) expandedKeys.update((m) => ({ ...m, [key]: true }));
      });
    }
  });

  const resolvePatchForFile = (file: DiffFileEntry): string => {
    const cached = filePatchCache()[diffFileKey(file)];
    if (cached !== undefined) return cached;
    return file.kind === "staged" ? "" : (parsedPatchMap().get(file.path)?.patch ?? "");
  };

  const resolveStatsForFile = (file: DiffFileEntry): { added: number; deleted: number } => {
    const cached = filePatchCache()[diffFileKey(file)];
    if (cached !== undefined) return countPatchLineStats(cached);
    if (file.kind === "staged") return { added: 0, deleted: 0 };
    const slice = parsedPatchMap().get(file.path);
    return slice ? { added: slice.added, deleted: slice.deleted } : { added: 0, deleted: 0 };
  };

  const toggleFileExpanded = (file: DiffFileEntry) => {
    const key = diffFileKey(file);
    const nextOpen = !expandedKeys()[key];
    expandedKeys.update((m) => ({ ...m, [key]: nextOpen }));
    if (!nextOpen) return;
    const root = props.store.repoRoot().trim();
    if (!root || loadingFileKeys()[key]) return;
    const hasExisting = Boolean(resolvePatchForFile(file).trim());
    if (!hasExisting) loadingFileKeys.update((m) => ({ ...m, [key]: true }));
    const opts = file.kind === "staged" ? { path: file.path, staged: true } : { path: file.path };
    void nativeBridge
      .gitDiff(root, opts)
      .then((res) => {
        if (res.patch !== undefined) {
          const sliced = splitUnifiedDiffByFile(res.patch).get(file.path)?.patch ?? res.patch;
          filePatchCache.update((m) => ({ ...m, [key]: sliced }));
        }
      })
      .catch(() => {
        if (!hasExisting) filePatchCache.update((m) => ({ ...m, [key]: "" }));
      })
      .finally(() => {
        if (!hasExisting) loadingFileKeys.update((m) => ({ ...m, [key]: false }));
      });
  };

  const acceptButtonLabel = computed<string>(() =>
    resolveAcceptButtonLabel({
      diffThreadId: props.store.diffThreadId(),
      selectedPath: props.store.selectedDiffPath(),
      files: props.store.diffFiles(),
      isEn: isEn(),
    }),
  );
  const isLargeRawDiff = computed(
    () => props.store.diffPatch().length > LARGE_DIFF_CHAR_THRESHOLD && !expandLargeDiff(),
  );

  const handleCopyPatch = async () => {
    const patch = props.store.diffPatch();
    if (!patch.trim()) return;
    await copyPatchSafe(patch);
    copiedPatch.set(true);
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copiedPatch.set(false); copyTimer = null; }, 1800);
  };

  const handleDecision = async (kind: "accept" | "reject") => {
    const fn = kind === "accept" ? props.onAcceptDiff : props.onRejectDiff;
    if (!fn || submitting() !== null) return;
    if (kind === "accept") confirmingReject.set(false);
    submitting.set(kind);
    try {
      await Promise.resolve(fn(props.store.diffPatch(), props.store.selectedDiffPath()));
      if (kind === "reject") confirmingReject.set(false);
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

  const handleCommit = async () => {
    const msg = commitMsg().trim();
    if (!msg || committing()) return;
    committing.set(true);
    try {
      if (await props.store.commitStaged(msg)) {
        commitMsg.set("");
        filePatchCache.set({});
        gitActionsOpen.set(false);
      }
    } finally {
      committing.set(false);
    }
  };

  const confirmDiscard = async () => {
    const target = discardTarget();
    const isAll = discardAllPending();
    discardTarget.set(null);
    discardAllPending.set(false);
    filePatchCache.set({});
    if (isAll) { await props.store.discardFiles({ includeUntracked: false }); return; }
    if (target) {
      await props.store.discardFiles({
        paths: [target.path],
        includeUntracked: target.kind === "untracked",
      });
    }
  };

  const sourceFilterTabs = () =>
    buildSourceFilterTabs({
      allCount: props.store.diffFiles().length,
      unstagedCount: unstagedFiles().length,
      stagedCount: stagedFiles().length,
      untrackedCount: untrackedFiles().length,
      hasTurnSource: hasTurnSource(),
      turnCount: turnChangedPaths().size,
      isEn: isEn(),
    });

  return (
    <View testID="diff-inspector-pane" class="flex-1 bg-background flex-col min-h-0">
      <If
        when={!isEmptyState()}
        else={
          <View testID={hasRepoRoot() ? "diff-empty-clean" : "diff-empty-no-dir"} class="flex-1">
            <ToneEmpty
              title={hasRepoRoot() ? t("agent.diff.noChanges") : t("agent.diff.pickDirPrompt")}
              actionLabel={hasRepoRoot() ? t("agent.diff.refresh") : t("agent.diff.pickDir")}
              onAction={() => void (hasRepoRoot() ? props.store.loadDiff() : pickAndTrustWorkspace())}
            />
          </View>
        }
      >
        <If when={isGitRepoBound()}>
          <DiffRepoBar
            branch={props.store.gitStatus()?.branch || "HEAD"}
            added={props.store.diffStats().added}
            deleted={props.store.diffStats().deleted}
            stagedCount={stagedFiles().length}
            unstagedCount={unstagedFiles().length}
            gitActionsOpen={gitActionsOpen()}
            commitMsg={commitMsg()}
            committing={committing()}
            onGitActionsOpenChange={(open) => gitActionsOpen.set(open)}
            onCommitMsgChange={(val) => commitMsg.set(val)}
            onStageAll={() => { filePatchCache.set({}); void props.store.stageFiles(); }}
            onUnstageAll={() => { filePatchCache.set({}); void props.store.unstageFiles(); }}
            onDiscardAll={() => { gitActionsOpen.set(false); discardAllPending.set(true); }}
            onCommit={() => void handleCommit()}
          />
        </If>

        <DiffFilterBar
          tabs={sourceFilterTabs()}
          activeFilter={sourceFilter()}
          layout={props.store.diffLayout}
          hasPatch={hasPatch()}
          copiedPatch={copiedPatch()}
          loadingDiff={props.store.loadingDiff()}
          onFilterChange={(next) => sourceFilter.set(next)}
          onCopyPatch={() => void handleCopyPatch()}
          onRefresh={() => { filePatchCache.set({}); void props.store.loadDiff(); }}
        />

        <View class="flex-1 min-h-0">
          <If
            when={props.store.diffFiles().length > 0}
            else={
              <If
                when={!isLargeRawDiff()}
                else={
                  <ToneEmpty
                    title={t("agent.code.expand")}
                    actionLabel={t("agent.code.expand")}
                    onAction={() => expandLargeDiff.set(true)}
                  />
                }
              >
                <DiffView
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
            }
          >
            <If
              when={filteredFiles().length > 0}
              else={
                <View testID="diff-filter-empty" class="flex-1">
                  <ToneEmpty
                    title={isEn() ? "No files in this category" : "当前筛选下暂无变更文件"}
                    actionLabel={t("agent.diff.allChanges")}
                    onAction={() => sourceFilter.set("all")}
                  />
                </View>
              }
            >
              <Scroll testID="diff-accordion-list" class="flex-1">
                <Each of={filteredFiles()} key={(f) => diffFileKey(f)}>
                  {(file) => {
                    const key = () => diffFileKey(file());
                    const stats = () => resolveStatsForFile(file());
                    return (
                      <DiffFileAccordionCard
                        file={file()}
                        expanded={Boolean(expandedKeys()[key()])}
                        loadingPatch={Boolean(loadingFileKeys()[key()])}
                        patch={resolvePatchForFile(file())}
                        added={stats().added}
                        deleted={stats().deleted}
                        layout={props.store.diffLayout()}
                        onToggleExpand={() => toggleFileExpanded(file())}
                        onStage={() => { filePatchCache.set({}); void props.store.stageFiles([file().path]); }}
                        onUnstage={() => { filePatchCache.set({}); void props.store.unstageFiles([file().path]); }}
                        onDiscard={() => discardTarget.set(file())}
                      />
                    );
                  }}
                </Each>
              </Scroll>
            </If>
          </If>
        </View>

        <If when={hasPatch() && hasDecisionBar()}>
          <DiffDecisionFooter
            summaryLabel={
              props.store.selectedDiffPath() ??
              `+${props.store.diffStats().added} -${props.store.diffStats().deleted}`
            }
            acceptLabel={acceptButtonLabel()}
            hasAccept={Boolean(props.onAcceptDiff)}
            hasReject={Boolean(props.onRejectDiff)}
            confirmingReject={confirmingReject()}
            submitting={submitting()}
            onAccept={() => void handleDecision("accept")}
            onRequestReject={() => confirmingReject.set(true)}
            onCancelReject={() => confirmingReject.set(false)}
            onConfirmReject={() => void handleDecision("reject")}
          />
        </If>
      </If>

      <ToneDialog
        open={Boolean(discardTarget()) || discardAllPending()}
        role="alertdialog"
        title={t("agent.diff.discardTitle")}
        description={t("agent.diff.discardDesc", {
          path: discardTarget()?.path ?? t("agent.diff.allChanges"),
        })}
        onClose={() => { discardTarget.set(null); discardAllPending.set(false); }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => { discardTarget.set(null); discardAllPending.set(false); }}
            />
            <ToneButton
              variant="danger"
              label={t("agent.diff.confirmDiscard")}
              testID="diff-confirm-discard-btn"
              onPress={() => void confirmDiscard()}
            />
          </>
        }
      />
    </View>
  );
}
