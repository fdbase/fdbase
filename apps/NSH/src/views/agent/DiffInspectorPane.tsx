/**
 * DiffInspectorPane — Native `<DiffView>` wired to real zero-IPC Git operations:
 * - `gitStatus` / `gitDiff` / `worktreeDiff` with staged / unstaged / untracked grouping
 * - Single-file & All Stage (`gitStage`), Unstage (`gitUnstage`), Discard (`gitDiscard` via `ToneDialog`),
 *   and Commit (`gitCommit` with IME-safe message input) (ZC-19)
 * - Large diff guard, `split`/`unified` switch, `tabular-nums` stats, zero `text-[11px]`.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, DiffView } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, typographyPrefs } from "../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../lib/typography";
import {
  FileTypeIcon,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import type { AgentWorkbenchStore, DiffFileEntry } from "./agentState";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

const diffLayoutItems = (): readonly ToneSegmentedItem<"split" | "unified">[] => [
  { value: "split", label: t("agent.diff.split"), testID: "diff-layout-split" },
  { value: "unified", label: t("agent.diff.unified"), testID: "diff-layout-unified" },
];

const LARGE_DIFF_CHAR_THRESHOLD = 180_000;

export interface DiffInspectorPaneProps {
  store: AgentWorkbenchStore;
}

export function DiffInspectorPane(props: DiffInspectorPaneProps): JSX.Element {
  const commitMsg = signal("");
  const committing = signal(false);
  const discardTarget = signal<DiffFileEntry | null>(null);
  const discardAllPending = signal(false);
  const expandLargeDiff = signal(false);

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
    return props.store.diffFiles().find((f) => f.path === sel) ?? null;
  });

  const isLargeDiff = computed(
    () => props.store.diffPatch().length > LARGE_DIFF_CHAR_THRESHOLD && !expandLargeDiff(),
  );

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
      {/* Header: Branch, Stats, Split/Unified & Refresh */}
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
              onPress={() => void props.store.loadDiff(null, null)}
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
                const isSelected = () => props.store.selectedDiffPath() === file().path;
                const badgeChar = () =>
                  file().status ||
                  (file().kind === "staged" ? "S" : file().kind === "untracked" ? "U" : "M");
                return (
                  <Button
                    selected={isSelected()}
                    style={resolveMotionStyle(AGENT_MOTION.hover)}
                    onPress={() => void props.store.loadDiff(null, file().path)}
                    class={`px-2 py-0.5 rounded-sm flex-row items-center gap-1.5 ${
                      isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                    }`}
                  >
                    <FileTypeIcon name={file().path} size={13} />
                    <Text class="text-xs font-mono text-ink-tertiary">{badgeChar()}</Text>
                    <Text class="text-xs font-mono text-foreground">{file().path}</Text>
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
          when={Boolean(props.store.diffPatch().trim())}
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
