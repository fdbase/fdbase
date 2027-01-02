/**
 * DiffInspectorChrome — Compact Git Repo Bar (branch chip + `Commit / Stage` popover),
 * Filter & Utility Bar (`全部变更` / `本轮变更` / `未暂存` / `已暂存` / `未跟踪` + Split/Unified +
 * Copy Patch + Refresh), and Accept/Discard Decision Footer with inline confirmation strip.
 */
import { Clipboard, type JSX, Scroll, type Signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  ToneButton,
  ToneIcon,
  ToneInput,
  TonePopover,
  TonePopoverContent,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import type { DiffFileEntry } from "./agentTypes";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export type DiffSourceFilter = "all" | "unstaged" | "staged" | "untracked" | "turn";

export interface DiffFilterTabItem {
  id: DiffSourceFilter;
  label: string;
  count?: number;
}

export async function copyPatchSafe(patch: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") await Clipboard.writeText(patch);
    else if (typeof Clipboard.write === "function") await Clipboard.write({ text: patch });
  } catch {
    // keep UI feedback intact in headless test runners without OS clipboard
  }
}

export function buildSourceFilterTabs(params: {
  allCount: number;
  unstagedCount: number;
  stagedCount: number;
  untrackedCount: number;
  hasTurnSource: boolean;
  turnCount: number;
  isEn: boolean;
}): DiffFilterTabItem[] {
  const tabs: DiffFilterTabItem[] = [
    { id: "all", label: t("agent.diff.allChanges"), count: params.allCount },
    { id: "unstaged", label: params.isEn ? "Unstaged" : "未暂存", count: params.unstagedCount },
    { id: "staged", label: params.isEn ? "Staged" : "已暂存", count: params.stagedCount },
    { id: "untracked", label: params.isEn ? "Untracked" : "未跟踪", count: params.untrackedCount },
  ];
  if (params.hasTurnSource) {
    tabs.splice(1, 0, {
      id: "turn",
      label: params.isEn ? "This turn" : "本轮变更",
      count: params.turnCount > 0 ? params.turnCount : undefined,
    });
  }
  return tabs;
}

export function resolveAcceptButtonLabel(params: {
  diffThreadId: string | null;
  selectedPath: string | null;
  files: readonly DiffFileEntry[];
  isEn: boolean;
}): string {
  if (params.diffThreadId !== null) {
    return params.isEn ? "Refresh worktree diff" : "刷新 Worktree 差异";
  }
  if (params.selectedPath) {
    const entry = params.files.find((f) => f.path === params.selectedPath);
    if (entry && entry.kind !== "staged") return params.isEn ? "Stage file" : "暂存此文件";
    return params.isEn ? "Refresh diff" : "刷新差异";
  }
  return params.files.some((f) => f.kind !== "staged")
    ? params.isEn ? "Stage changes" : "暂存变更"
    : params.isEn ? "Refresh diff" : "刷新差异";
}

const diffLayoutItems = (): readonly ToneSegmentedItem<"split" | "unified">[] => [
  { value: "split", label: t("agent.diff.split"), testID: "diff-layout-split" },
  { value: "unified", label: t("agent.diff.unified"), testID: "diff-layout-unified" },
];

export interface DiffRepoBarProps {
  branch: string;
  added: number;
  deleted: number;
  stagedCount: number;
  unstagedCount: number;
  gitActionsOpen: boolean;
  commitMsg: string;
  committing: boolean;
  onGitActionsOpenChange: (open: boolean) => void;
  onCommitMsgChange: (value: string) => void;
  onStageAll: () => void;
  onUnstageAll: () => void;
  onDiscardAll: () => void;
  onCommit: () => void;
}

export function DiffRepoBar(props: DiffRepoBarProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";

  return (
    <View
      testID="diff-repo-bar"
      class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2 shrink-0"
    >
      <View class="flex-row items-center gap-2 min-w-0 flex-1">
        <ToneIcon name="git-branch" size={12} class="tint-ink-secondary shrink-0" />
        <Text class="text-sm font-mono text-foreground truncate">{props.branch || "HEAD"}</Text>
        <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
          {`+${props.added} -${props.deleted}`}
        </Text>
      </View>

      <TonePopover
        open={props.gitActionsOpen}
        onOpenChange={(event) => props.onGitActionsOpenChange(event.open)}
        placement="bottom"
        align="end"
        popupClass="w-[296px] p-2.5"
        trigger={
          <Button
            testID="diff-git-actions-trigger"
            accessibilityLabel={isEn() ? "Stage & Commit" : "暂存与提交"}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            class="min-h-8 px-2.5 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 shrink-0"
          >
            <ToneIcon name="check-square" size={12} class="tint-ink-secondary shrink-0" />
            <Text class="text-base text-foreground tabular-nums">
              {props.stagedCount > 0
                ? isEn() ? `Commit (${props.stagedCount})` : `提交 (${props.stagedCount})`
                : isEn() ? "Commit / Stage" : "暂存 / 提交"}
            </Text>
          </Button>
        }
      >
        <TonePopoverContent testID="diff-git-actions-popover" class="gap-2.5">
          <View class="flex-row items-center justify-between gap-1.5 flex-wrap">
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("agent.diff.stageAll")}
              testID="diff-stage-all-btn"
              onPress={props.onStageAll}
            />
            <If when={props.stagedCount > 0}>
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("agent.diff.unstageAll")}
                testID="diff-unstage-all-btn"
                onPress={props.onUnstageAll}
              />
            </If>
            <If when={props.unstagedCount > 0}>
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("agent.diff.discard")}
                testID="diff-discard-all-btn"
                onPress={props.onDiscardAll}
              />
            </If>
          </View>

          <View class="border-t border-border pt-2 gap-1.5">
            <ToneInput
              value={props.commitMsg}
              placeholder={t("agent.diff.commitPlaceholder")}
              accessibilityLabel={t("agent.diff.commitPlaceholder")}
              testID="diff-commit-input"
              onChange={props.onCommitMsgChange}
              onSubmit={props.onCommit}
            />
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm text-ink-tertiary tabular-nums">
                {props.stagedCount > 0
                  ? t("agent.diff.stagedSection", { count: props.stagedCount })
                  : isEn() ? "Stage files to commit" : "请先暂存待提交文件"}
              </Text>
              <ToneButton
                variant="primary"
                size="sm"
                label={t("agent.diff.commit")}
                busy={props.committing}
                disabled={!props.commitMsg.trim() || props.stagedCount === 0}
                testID="diff-commit-btn"
                onPress={props.onCommit}
              />
            </View>
          </View>
        </TonePopoverContent>
      </TonePopover>
    </View>
  );
}

export interface DiffFilterBarProps {
  tabs: DiffFilterTabItem[];
  activeFilter: DiffSourceFilter;
  layout: Signal<"split" | "unified">;
  hasPatch: boolean;
  copiedPatch: boolean;
  loadingDiff: boolean;
  onFilterChange: (next: DiffSourceFilter) => void;
  onCopyPatch: () => void;
  onRefresh: () => void;
}

export function DiffFilterBar(props: DiffFilterBarProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const copyLabel = () =>
    props.copiedPatch ? (isEn() ? "Copied" : "已复制") : isEn() ? "Copy Patch" : "复制 Patch";

  return (
    <View
      testID="diff-filter-bar"
      class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2 flex-wrap shrink-0"
    >
      <Scroll horizontal={true} class="flex-1 min-w-[140px]" contentClass="flex-row items-center gap-1">
        <Each of={props.tabs} key={(tab) => tab.id}>
          {(tab) => {
            const active = () => props.activeFilter === tab().id;
            return (
              <Button
                testID={`diff-filter-${tab().id}`}
                selected={active()}
                style={resolveMotionStyle(AGENT_MOTION.hover)}
                onPress={() => props.onFilterChange(tab().id)}
                class={`min-h-7 px-2.5 py-0.5 rounded-md flex-row items-center gap-1 shrink-0 ${
                  active() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                }`}
              >
                <Text class={`text-sm ${active() ? "text-foreground font-medium" : "text-ink-secondary"}`}>
                  {tab().label}
                </Text>
                <If when={tab().count !== undefined}>
                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                    {String(tab().count)}
                  </Text>
                </If>
              </Button>
            );
          }}
        </Each>
      </Scroll>

      <View class="flex-row items-center gap-1.5 shrink-0">
        <ToneSegmented
          items={diffLayoutItems()}
          value={props.layout}
          accessibilityLabel={t("agent.diff.layoutA11y")}
          onChange={(layout) => props.layout.set(layout)}
        />
        <Button
          testID="diff-copy-patch-btn"
          disabled={!props.hasPatch}
          accessibilityLabel={copyLabel()}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={props.onCopyPatch}
          class="min-h-8 px-2.5 py-1 rounded-md bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1"
        >
          <ToneIcon
            name={props.copiedPatch ? "check" : "copy"}
            size={12}
            class={props.copiedPatch ? "tint-added shrink-0" : "tint-ink-secondary shrink-0"}
          />
          <Text class={`text-base ${props.copiedPatch ? "text-added font-medium" : "text-ink-secondary"}`}>
            {copyLabel()}
          </Text>
        </Button>
        <Button
          testID="diff-refresh-btn"
          disabled={props.loadingDiff}
          accessibilityLabel={t("common.refresh")}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={props.onRefresh}
          class="min-h-8 px-2.5 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1"
        >
          <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary shrink-0" />
          <Text class="text-base text-foreground">{t("common.refresh")}</Text>
        </Button>
      </View>
    </View>
  );
}

export interface DiffDecisionFooterProps {
  summaryLabel: string;
  acceptLabel: string;
  hasAccept: boolean;
  hasReject: boolean;
  confirmingReject: boolean;
  submitting: "accept" | "reject" | null;
  onAccept: () => void;
  onRequestReject: () => void;
  onCancelReject: () => void;
  onConfirmReject: () => void;
}

export function DiffDecisionFooter(props: DiffDecisionFooterProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";

  return (
    <View testID="diff-decision-footer" class="border-t border-border bg-surface shrink-0">
      <If
        when={props.confirmingReject}
        else={
          <View testID="diff-decision-bar" class="px-3 py-2 flex-row items-center justify-between gap-2">
            <Text class="text-sm font-mono text-ink-tertiary tabular-nums truncate">
              {props.summaryLabel}
            </Text>
            <View class="flex-row items-center gap-2 shrink-0">
              <If when={props.hasReject}>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  testID="diff-reject-btn"
                  disabled={props.submitting !== null}
                  label={isEn() ? "Discard changes" : "撤销变更"}
                  onPress={props.onRequestReject}
                />
              </If>
              <If when={props.hasAccept}>
                <ToneButton
                  variant="primary"
                  size="sm"
                  testID="diff-accept-btn"
                  busy={props.submitting === "accept"}
                  disabled={props.submitting !== null}
                  label={props.acceptLabel}
                  onPress={props.onAccept}
                />
              </If>
            </View>
          </View>
        }
      >
        <View testID="diff-reject-confirm-bar" class="px-3 py-2.5 bg-panel gap-2">
          <View class="flex-row items-center gap-2">
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <Text class="text-sm text-destructive flex-1">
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
              disabled={props.submitting !== null}
              label={isEn() ? "Cancel" : "取消"}
              onPress={props.onCancelReject}
            />
            <ToneButton
              variant="danger"
              size="sm"
              testID="diff-reject-confirm-btn"
              busy={props.submitting === "reject"}
              disabled={props.submitting !== null}
              label={isEn() ? "Confirm discard" : "确认撤销"}
              onPress={props.onConfirmReject}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
