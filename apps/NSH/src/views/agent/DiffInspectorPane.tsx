/**
 * DiffInspectorPane — Native `<DiffView>` wired to real zero-IPC `gitStatus`/`gitDiff`/`worktreeDiff`
 * with real file selector (modified/staged/untracked + CJK filenames), smooth `split`/`unified` switch,
 * `tabular-nums` stats, inline `选择目录` action, and Accept / Reject patch actions.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button, DiffView } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, typographyPrefs } from "../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../lib/typography";
import { FileTypeIcon, ToneEmpty, ToneSegmented, type ToneSegmentedItem } from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import { AGENT_MOTION } from "./motionPresets";

const diffLayoutItems = (): readonly ToneSegmentedItem<"split" | "unified">[] => [
  { value: "split", label: t("agent.diff.split"), testID: "diff-layout-split" },
  { value: "unified", label: t("agent.diff.unified"), testID: "diff-layout-unified" },
];

export interface DiffInspectorPaneProps {
  store: AgentWorkbenchStore;
}

export function DiffInspectorPane(props: DiffInspectorPaneProps): JSX.Element {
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

  return (
    <View class="flex-1 bg-background flex-col min-h-0">
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2">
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
            onPress={() => void props.store.loadDiff()}
            class="px-2.5 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98]"
          >
            <Text class="text-xs text-foreground">{t("common.refresh")}</Text>
          </Button>
        </View>
      </View>

      {/* Real Changed-Files Strip from gitStatus (supports CJK filenames) */}
      <If when={props.store.diffFiles().length > 0}>
        <View class="border-b border-border bg-surface">
          <Scroll horizontal={true} contentClass="px-3 py-1.5 flex-row items-center gap-1.5">
            <Button
              selected={props.store.selectedDiffPath() === null}
              style={AGENT_MOTION.hover}
              onPress={() => void props.store.loadDiff(null, null)}
              class={`px-2 py-0.5 rounded-md ${props.store.selectedDiffPath() === null ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
            >
              <Text class="text-xs font-medium text-foreground">{t("agent.diff.allChanges")}</Text>
            </Button>
            <Each of={props.store.diffFiles()} key={(f) => f.path}>
              {(file) => {
                const isSelected = () => props.store.selectedDiffPath() === file().path;
                const badgeChar = () =>
                  file().status ||
                  (file().kind === "staged" ? "S" : file().kind === "untracked" ? "U" : "M");
                return (
                  <Button
                    selected={isSelected()}
                    style={AGENT_MOTION.hover}
                    onPress={() => void props.store.loadDiff(null, file().path)}
                    class={`px-2 py-0.5 rounded-md flex-row items-center gap-1.5 ${isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
                  >
                    <FileTypeIcon name={file().path} size={13} />
                    <Text class="text-xs font-mono text-ink-tertiary">{badgeChar()}</Text>
                    <Text class="text-xs font-mono text-foreground">{file().path}</Text>
                  </Button>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </If>

      {/* Accept / Reject Patch Action Bar (placed above DiffView so bottom-right toasts never cover it) */}
      <If when={Boolean(props.store.diffPatch().trim())}>
        <View
          testID="diff-decision-bar"
          class="px-3 py-2 border-b border-border bg-surface flex-row items-center justify-between gap-2"
        >
          <Text testID="diff-decision-status" class="text-xs text-ink-secondary">
            {props.store.diffDecisionStatus() === "accepted"
              ? "已标记接受当前变更"
              : props.store.diffDecisionStatus() === "rejected"
                ? "已拒绝当前变更"
                : "审阅当前代码差异"}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <Button
              testID="diff-reject-btn"
              style={AGENT_MOTION.press}
              onPress={() => void props.store.rejectCurrentDiff()}
              class="h-7 px-2.5 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.97] items-center justify-center"
            >
              <Text class="text-xs font-medium text-foreground">拒绝</Text>
            </Button>
            <Button
              testID="diff-accept-btn"
              style={AGENT_MOTION.press}
              onPress={() => void props.store.acceptCurrentDiff()}
              class="h-7 px-2.5 rounded-md bg-primary active:scale-[0.97] items-center justify-center"
            >
              <Text class="text-xs font-medium text-primary-foreground">接受变更</Text>
            </Button>
          </View>
        </View>
      </If>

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
      </View>
    </View>
  );
}
