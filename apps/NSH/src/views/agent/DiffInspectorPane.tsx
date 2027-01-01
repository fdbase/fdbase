/**
 * DiffInspectorPane — Native `<DiffView>` wired to real zero-IPC Git operations:
 * - `gitStatus` / `gitDiff` / `worktreeDiff` with staged / unstaged / untracked grouping
 * - Single-file & All Stage (`gitStage`), Unstage (`gitUnstage`), Discard (`gitDiscard` via `ToneDialog`),
 *   and Commit (`gitCommit` with IME-safe message input) (ZC-19)
 * - One-click Copy Patch (1.8s feedback), optional Accept / Discard decision footer with
 *   inline irreversible confirmation strip (zero native alert/confirm), large diff guard,
 *   `split`/`unified` switch, `tabular-nums` stats, zero `text-[11px]`.
 */
import { cleanup, Clipboard, computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, DiffView } from "nsh/base";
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
  ToneTooltip,
} from "../../ui";
import type { AgentWorkbenchStore, DiffFileEntry } from "./agentState";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

const diffLayoutItems = (): readonly ToneSegmentedItem<"split" | "unified">[] => [
  { value: "split", label: t("agent.diff.split"), testID: "diff-layout-split" },
  { value: "unified", label: t("agent.diff.unified"), testID: "diff-layout-unified" },
];

const LARGE_DIFF_CHAR_THRESHOLD = 180_000;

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
}

export function DiffInspectorPane(props: DiffInspectorPaneProps): JSX.Element {
  const commitMsg = signal("");
  const committing = signal(false);
  const discardTarget = signal<DiffFileEntry | null>(null);
  const discardAllPending = signal(false);
  const expandLargeDiff = signal(false);
  const copiedPatch = signal(false);
  const confirmingReject = signal(false);
  const submitting = signal<"accept" | "reject" | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });

  const isEn = () => resolvedLocale() === "en";
  const hasPatch = () => Boolean(props.store.diffPatch().trim());
  const hasDecisionBar = () => Boolean(props.onAcceptDiff || props.onRejectDiff);

  const stagedFiles = computed(() =>
    props.store.diffFiles().filter((f) => f.kind === "staged"),
  );
  const unstagedFiles = computed(() =>
    props.store.diffFiles().filter((f) => f.kind === "modified"),
  );
  const untrackedFiles = computed(() =>
    props.store.diffFiles().filter((f) => f.kind === "untracked"),
  );

  const selectedEntry = computed<DiffFileEntry | null>(() => {
    const sel = props.store.selectedDiffPath();
    if (!sel) return null;
    const selKind = props.store.selectedDiffKind();
    if (selKind) {
      const exact = props.store.diffFiles().find((f) => f.path === sel && f.kind === selKind);
      if (exact) return exact;
    }
    return props.store.diffFiles().find((f) => f.path === sel) ?? null;
  });

  const acceptButtonLabel = computed<string>(() => {
    if (props.store.diffThreadId() !== null) {
      return isEn() ? "Refresh worktree diff" : "刷新 Worktree 差异";
    }
    const sel = selectedEntry();
    if (sel) {
      if (sel.kind !== "staged") return isEn() ? "Stage file" : "暂存此文件";
      return isEn() ? "Refresh diff" : "刷新差异";
    }
    const hasUnstagedOrUntracked = props.store.diffFiles().some((f) => f.kind !== "staged");
    if (hasUnstagedOrUntracked) {
      return isEn() ? "Stage changes" : "暂存变更";
    }
    return isEn() ? "Refresh diff" : "刷新差异";
  });

  const isLargeDiff = computed(
    () => props.store.diffPatch().length > LARGE_DIFF_CHAR_THRESHOLD && !expandLargeDiff(),
  );

  const tooltipForFile = (file: DiffFileEntry): string => {
    const tag =
      file.kind === "staged"
        ? isEn() ? "staged" : "已暂存"
        : file.kind === "untracked"
          ? isEn() ? "untracked" : "未跟踪"
          : isEn() ? "unstaged" : "未暂存";
    return `${file.path} (${tag})`;
  };

  const badgeClassForFile = (kind: DiffFileEntry["kind"]): string =>
    kind === "staged" ? "text-added" : kind === "untracked" ? "text-ink-tertiary" : "text-attention";

  const copyPatchLabel = () => {
    if (copiedPatch()) return isEn() ? "Copied" : "已复制";
    return isEn() ? "Copy Patch" : "复制 Patch";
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

  const handleCommit = async () => {
    const msg = commitMsg().trim();
    if (!msg || committing()) return;
    committing.set(true);
    try {
      const ok = await props.store.commitStaged(msg);
      if (ok) commitMsg.set("");
    } finally {
      committing.set(false);
    }
  };

  const confirmDiscard = async () => {
    const target = discardTarget();
    const isAll = discardAllPending();
    discardTarget.set(null);
    discardAllPending.set(false);
    if (isAll) {
      await props.store.discardFiles({ includeUntracked: false });
      return;
    }
    if (target) {
      await props.store.discardFiles({
        paths: [target.path],
        includeUntracked: target.kind === "untracked",
      });
    }
  };

  return (
    <View class="flex-1 bg-background flex-col min-h-0">
      {/* Header: Branch, Stats, Copy Patch, Split/Unified & Refresh */}
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2 flex-wrap">
        <View class="flex-row items-center gap-2 min-w-0">
          <If when={Boolean(props.store.gitStatus()?.branch)}>
            <Text class="text-xs font-mono text-ink-secondary truncate">
              {props.store.gitStatus()?.branch}
            </Text>
          </If>
          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
            {`+${props.store.diffStats().added} -${props.store.diffStats().deleted}`}
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <Button
            testID="diff-copy-patch-btn"
            disabled={!hasPatch()}
            accessibilityLabel={copyPatchLabel()}
            style={resolveMotionStyle(AGENT_MOTION.press)}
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
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => void props.store.loadDiff()}
            class="px-2.5 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98]"
          >
            <Text class="text-xs text-foreground">{t("common.refresh")}</Text>
          </Button>
        </View>
      </View>

      {/* Changed-Files Strip + Bulk Stage / Unstage / Selected File Actions */}
      <If when={props.store.diffFiles().length > 0}>
        <View class="border-b border-border bg-surface gap-1.5 py-1.5">
          <Scroll horizontal={true} contentClass="px-3 flex-row items-center gap-1.5">
            <Button
              selected={props.store.selectedDiffPath() === null}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={() => void props.store.loadDiff(null, null, null)}
              class={`px-2 py-0.5 rounded-sm ${
                props.store.selectedDiffPath() === null
                  ? "bg-tint-strong"
                  : "bg-transparent hover:bg-tint-field"
              }`}
            >
              <Text class="text-xs font-medium text-foreground">{t("agent.diff.allChanges")}</Text>
            </Button>
            <Each of={props.store.diffFiles()} key={(f) => `${f.kind}:${f.path}`}>
              {(file) => {
                const isSelected = () =>
                  props.store.selectedDiffPath() === file().path &&
                  (props.store.selectedDiffKind() === null || props.store.selectedDiffKind() === file().kind);
                const badgeChar = () =>
                  file().kind === "staged" ? "S" : file().kind === "untracked" ? "U" : file().status || "M";
                const shortName = () => file().path.split("/").pop() || file().path;
                const tip = () => tooltipForFile(file());
                return (
                  <Button
                    testID={`diff-file-chip-${file().kind}-${file().path}`}
                    selected={isSelected()}
                    accessibilityLabel={tip()}
                    tooltip={<ToneTooltip label={tip()} placement="top" />}
                    style={resolveMotionStyle(AGENT_MOTION.hover)}
                    onPress={() => void props.store.loadDiff(null, file().path, file().kind)}
                    class={`px-2 py-0.5 rounded-sm flex-row items-center gap-1.5 max-w-[200px] shrink-0 ${
                      isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                    }`}
                  >
                    <FileTypeIcon name={file().path} size={13} />
                    <Text class={`text-xs font-mono shrink-0 ${badgeClassForFile(file().kind)}`}>{badgeChar()}</Text>
                    <Text class="text-xs font-mono text-foreground truncate min-w-0">{shortName()}</Text>
                  </Button>
                );
              }}
            </Each>
          </Scroll>

          {/* Stage / Unstage / Discard Action Bar */}
          <View class="px-3 flex-row items-center justify-between gap-2 flex-wrap">
            <View class="flex-row items-center gap-2">
              <If when={stagedFiles().length > 0}>
                <Text class="text-xs text-added tabular-nums">
                  {t("agent.diff.stagedSection", { count: stagedFiles().length })}
                </Text>
              </If>
              <If when={unstagedFiles().length > 0}>
                <Text class="text-xs text-ink-secondary tabular-nums">
                  {t("agent.diff.unstagedSection", { count: unstagedFiles().length })}
                </Text>
              </If>
              <If when={untrackedFiles().length > 0}>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {t("agent.diff.untrackedSection", { count: untrackedFiles().length })}
                </Text>
              </If>
            </View>

            <View class="flex-row items-center gap-1.5 flex-wrap">
              <If
                when={Boolean(selectedEntry())}
                else={
                  <>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      label={t("agent.diff.stageAll")}
                      testID="diff-stage-all-btn"
                      onPress={() => void props.store.stageFiles()}
                    />
                    <If when={stagedFiles().length > 0}>
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={t("agent.diff.unstageAll")}
                        testID="diff-unstage-all-btn"
                        onPress={() => void props.store.unstageFiles()}
                      />
                    </If>
                    <If when={unstagedFiles().length > 0}>
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={t("agent.diff.discard")}
                        testID="diff-discard-all-btn"
                        onPress={() => discardAllPending.set(true)}
                      />
                    </If>
                  </>
                }
              >
                <If when={selectedEntry()?.kind !== "staged"}>
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    label={t("agent.diff.stage")}
                    testID="diff-stage-file-btn"
                    onPress={() => {
                      const entry = selectedEntry();
                      if (entry) void props.store.stageFiles([entry.path]);
                    }}
                  />
                </If>
                <If when={selectedEntry()?.kind === "staged"}>
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={t("agent.diff.unstage")}
                    testID="diff-unstage-file-btn"
                    onPress={() => {
                      const entry = selectedEntry();
                      if (entry) void props.store.unstageFiles([entry.path]);
                    }}
                  />
                </If>
                <If when={selectedEntry()?.kind !== "staged"}>
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={t("agent.diff.discard")}
                    testID="diff-discard-file-btn"
                    onPress={() => {
                      const entry = selectedEntry();
                      if (entry) discardTarget.set(entry);
                    }}
                  />
                </If>
              </If>
            </View>
          </View>

          {/* Commit Strip (shown when staged changes exist) */}
          <If when={stagedFiles().length > 0}>
            <View class="px-3 pt-1 flex-row items-center gap-1.5">
              <ToneInput
                value={commitMsg()}
                placeholder={t("agent.diff.commitPlaceholder")}
                accessibilityLabel={t("agent.diff.commitPlaceholder")}
                testID="diff-commit-input"
                class="flex-1"
                onChange={(val) => commitMsg.set(val)}
                onSubmit={() => void handleCommit()}
              />
              <ToneButton
                variant="primary"
                size="sm"
                label={t("agent.diff.commit")}
                busy={committing()}
                disabled={!commitMsg().trim()}
                testID="diff-commit-btn"
                onPress={() => void handleCommit()}
              />
            </View>
          </If>
        </View>
      </If>

      {/* Main Diff Surface with Large-Diff Protection */}
      <View class="flex-1 min-h-0">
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
                title={t("agent.diff.noChanges")}
                actionLabel={t("agent.diff.refresh")}
                onAction={() => void props.store.loadDiff()}
              />
            </If>
          }
        >
          <If
            when={!isLargeDiff()}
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
        </If>
      </View>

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
                      label={acceptButtonLabel()}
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

      {/* Discard Irreversible Confirmation Dialog */}
      <ToneDialog
        open={Boolean(discardTarget()) || discardAllPending()}
        role="alertdialog"
        title={t("agent.diff.discardTitle")}
        description={t("agent.diff.discardDesc", {
          path: discardTarget()?.path ?? t("agent.diff.allChanges"),
        })}
        onClose={() => {
          discardTarget.set(null);
          discardAllPending.set(false);
        }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => {
                discardTarget.set(null);
                discardAllPending.set(false);
              }}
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
