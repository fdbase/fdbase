/**
 * WorktreeInspectorPane — Real Git Worktree list/create/switch/open-in-terminal/remove
 * with lifecycle hardening (ZC-24: `carryChanges` checkbox, `disk_bytes` tabular-nums usage,
 * `ok`/`prunable`/`orphan_leftover` health badges, active Run/PTY removal gate warning before
 * delete, and one-click "Clean Orphan Worktrees" via `ToneDialog` confirm) plus ZC-22 clean
 * omission of missing usage limits (never drawing empty quota cards).
 */
import { effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Checkbox } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  nativeBridge,
  type WorktreeHealthEntry,
  type WorktreeHealthStatus,
  type WorktreeScanReport,
} from "../../lib/native";
import { pushToast } from "../../lib/store";
import type { FallbackProfile, UsageLimitInfo, WorktreeInfo } from "../../lib/types";
import {
  EngineIcon,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
} from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import { animateAgentLayout, G2 } from "./motionPresets";

/** Formats a byte count cleanly for `tabular-nums` display (`B` / `KB` / `MB` / `GB`). */
export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const formatted = unitIdx === 0 ? String(Math.round(value)) : value.toFixed(1);
  return `${formatted} ${units[unitIdx]}`;
}

/**
 * Returns `true` only when a usage limit snapshot carries real quota or token data.
 * Missing/unavailable quotas are hidden cleanly instead of drawing empty quota cards (ZC-22).
 */
export function hasRenderableUsageLimit(usage: UsageLimitInfo): boolean {
  if (!usage || !usage.provider?.trim()) return false;
  if (usage.available === false) return false;
  const hasLimit =
    typeof usage.limitTokens === "number" &&
    Number.isFinite(usage.limitTokens) &&
    usage.limitTokens > 0;
  const hasPct =
    typeof usage.utilizationPct === "number" && Number.isFinite(usage.utilizationPct);
  const used =
    (typeof usage.usedTokens === "number" && Number.isFinite(usage.usedTokens)
      ? usage.usedTokens
      : 0) +
    (typeof usage.totalInputTokens === "number" && Number.isFinite(usage.totalInputTokens)
      ? usage.totalInputTokens
      : 0) +
    (typeof usage.totalOutputTokens === "number" && Number.isFinite(usage.totalOutputTokens)
      ? usage.totalOutputTokens
      : 0);
  return hasLimit || hasPct || used > 0;
}

function formatUsageDisplay(usage: UsageLimitInfo): string {
  const used =
    usage.usedTokens ?? (usage.totalInputTokens ?? 0) + (usage.totalOutputTokens ?? 0);
  if (usage.limitTokens != null && usage.limitTokens > 0) {
    const pct =
      usage.utilizationPct != null ? ` (${Math.round(usage.utilizationPct)}%)` : "";
    return `${used} / ${usage.limitTokens}${pct}`;
  }
  if (usage.utilizationPct != null) {
    return `${Math.round(usage.utilizationPct)}%`;
  }
  return `${used}`;
}

function resolveHealthBadge(
  status: WorktreeHealthStatus,
  isEn: boolean,
): { label: string; tone: "success" | "warning" | "danger" } {
  if (status === "orphan_leftover") {
    return { label: isEn ? "orphan_leftover" : "孤儿目录", tone: "danger" };
  }
  if (status === "prunable") {
    return { label: isEn ? "prunable" : "可修剪", tone: "warning" };
  }
  return { label: isEn ? "ok" : "正常", tone: "success" };
}

function resolveFallbackStatus(profile: FallbackProfile): {
  label: string;
  tone: "neutral" | "success" | "warning" | "danger";
} {
  if (profile.enabled === false) {
    return { label: t("agent.worktree.fallbackDisabled"), tone: "neutral" };
  }
  if (profile.healthState === "auth_blocked") {
    return { label: t("agent.worktree.fallbackBlocked"), tone: "danger" };
  }
  if (
    profile.healthState === "quota_cooldown" ||
    (profile.healthy === false && profile.isAvailable !== true)
  ) {
    const secs = profile.cooldownRemainingSecs;
    return {
      label:
        secs != null && secs > 0
          ? `${t("agent.worktree.fallbackCooldown")} ${secs}s`
          : t("agent.worktree.fallbackCooldown"),
      tone: "warning",
    };
  }
  return { label: t("agent.worktree.fallbackHealthy"), tone: "success" };
}

export interface WorktreeInspectorPaneProps {
  store: AgentWorkbenchStore;
  onOpenDiff?: () => void;
  onOpenTerminal?: (worktreePath: string) => void;
}

export function WorktreeInspectorPane(props: WorktreeInspectorPaneProps): JSX.Element {
  const repoInput = signal(props.store.repoRoot());
  const newThreadId = signal("");
  const carryChanges = signal(false);
  const creatingWorktree = signal(false);
  const cleanupTarget = signal<WorktreeInfo | null>(null);
  const checkingGate = signal(false);
  const removalGateWarning = signal<string | null>(null);
  const scanReport = signal<WorktreeScanReport | null>(null);
  const cleanOrphansDialogOpen = signal(false);
  const cleaningOrphans = signal(false);

  const isEn = () => resolvedLocale() === "en";

  const refreshHealthScan = async (explicitRoot?: string) => {
    const root = (explicitRoot ?? props.store.repoRoot()).trim();
    if (!root) {
      scanReport.set(null);
      return;
    }
    try {
      const report = await nativeBridge.worktreeScan(root);
      scanReport.set(report);
    } catch {
      scanReport.set(null);
    }
  };

  effect(() => {
    const root = props.store.repoRoot().trim();
    if (root && !repoInput().trim()) {
      repoInput.set(root);
    }
    queueMicrotask(() => {
      void refreshHealthScan(root);
    });
  });

  const findScanEntry = (threadId: string): WorktreeHealthEntry | null =>
    scanReport()?.entries.find((e) => e.threadId === threadId) ?? null;

  const orphanEntries = (): WorktreeHealthEntry[] =>
    (scanReport()?.entries ?? []).filter((e) => e.status === "orphan_leftover");

  const cleanableEntries = (): WorktreeHealthEntry[] =>
    (scanReport()?.entries ?? []).filter(
      (e) => e.status === "orphan_leftover" || e.status === "prunable",
    );

  const visibleUsageLimits = (): UsageLimitInfo[] =>
    props.store.usageLimits().filter(hasRenderableUsageLimit);

  const pickRepoFolder = async () => {
    try {
      const picked = await FileDialog.openFolder();
      if (picked) {
        await nativeBridge.trustGrant(picked, "standard").catch(() => undefined);
        repoInput.set(picked);
        props.store.repoRoot.set(picked);
        await Promise.all([
          props.store.loadWorktrees(),
          props.store.loadDiff(null, null),
          refreshHealthScan(picked),
        ]);
      }
    } catch {
      // ignore cancelled or unavailable dialog
    }
  };

  const handleCreate = async () => {
    const id = newThreadId().trim();
    if (!id || creatingWorktree()) return;
    const root = (repoInput().trim() || props.store.repoRoot()).trim();
    if (!root) return;
    props.store.repoRoot.set(root);
    creatingWorktree.set(true);
    try {
      if (carryChanges()) {
        const created = await nativeBridge.worktreeCreate({
          repoRoot: root,
          threadId: id,
          carryChanges: true,
        });
        animateAgentLayout(160);
        props.store.worktrees.update((list) => [
          created,
          ...list.filter((w) => w.threadId !== created.threadId),
        ]);
        props.store.activeWorktreeThreadId.set(created.threadId);
      } else {
        await props.store.createWorktree(id);
      }
      newThreadId.set("");
      await refreshHealthScan(root);
    } catch (err) {
      pushToast({
        title: t("agent.err.createWorktreeFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      creatingWorktree.set(false);
    }
  };

  const openRemoveDialog = async (wt: WorktreeInfo) => {
    cleanupTarget.set(wt);
    removalGateWarning.set(null);
    const root = props.store.repoRoot().trim();
    if (!root) return;
    checkingGate.set(true);
    try {
      const gate = await nativeBridge.worktreeCheckRemovalGate(root, wt.threadId);
      if (cleanupTarget()?.threadId !== wt.threadId) return;
      if (gate.blocked && gate.occupiedBy) {
        removalGateWarning.set(gate.occupiedBy);
      }
    } catch {
      // keep dialog usable even if gate check is unavailable in test doubles
    } finally {
      checkingGate.set(false);
    }
  };

  const handleConfirmCleanOrphans = async () => {
    const root = props.store.repoRoot().trim();
    if (!root || cleaningOrphans()) return;
    cleaningOrphans.set(true);
    try {
      const res = await nativeBridge.worktreeCleanOrphans(root);
      cleanOrphansDialogOpen.set(false);
      await Promise.all([props.store.loadWorktrees(), refreshHealthScan(root)]);
      const removedCount = res.removedOrphans.length;
      const reclaimed = formatDiskBytes(res.reclaimedBytes);
      pushToast({
        title: isEn()
          ? `Cleaned ${removedCount} orphan worktree${removedCount === 1 ? "" : "s"} (${reclaimed})`
          : `已清理 ${removedCount} 个孤儿工作树（释放 ${reclaimed}）`,
        description:
          res.skippedOccupied.length > 0
            ? isEn()
              ? `Skipped ${res.skippedOccupied.length} active/occupied worktree(s).`
              : `已跳过 ${res.skippedOccupied.length} 个正在占用中的目录。`
            : undefined,
        severity: res.skippedOccupied.length > 0 ? "warning" : "success",
      });
    } catch (err) {
      pushToast({
        title: isEn() ? "Orphan cleanup failed" : "清理孤儿工作树失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      cleaningOrphans.set(false);
    }
  };

  const totalOrphanBytes = () =>
    cleanableEntries().reduce((sum, entry) => sum + (entry.diskBytes ?? 0), 0);

  return (
    <View class="flex-1 bg-background flex-col min-h-0">
      <Scroll class="flex-1" contentClass="p-3 gap-3">
        <View style={G2} class="rounded-[16px] bg-surface p-3 gap-2.5">
          <View class="flex-row items-end gap-1.5">
            <ToneInput
              label={t("agent.worktree.repoDir")}
              value={repoInput()}
              placeholder="/path/to/repo"
              testID="worktree-repo-input"
              class="flex-1"
              onChange={(v) => repoInput.set(v)}
              onCommittedChange={(v) => {
                props.store.repoRoot.set(v.trim());
                void props.store.loadWorktrees();
                void refreshHealthScan(v.trim());
              }}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("common.select")}
              onPress={() => void pickRepoFolder()}
            />
          </View>

          <View class="flex-row items-end gap-1.5">
            <ToneInput
              label={t("agent.worktree.new")}
              value={newThreadId()}
              placeholder={t("agent.worktree.branchPlaceholder")}
              testID="worktree-thread-input"
              class="flex-1"
              onChange={(v) => newThreadId.set(v)}
              onSubmit={() => void handleCreate()}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              busy={creatingWorktree()}
              label={t("common.create")}
              testID="worktree-create-btn"
              onPress={() => void handleCreate()}
            />
          </View>

          <Checkbox
            checked={carryChanges()}
            testID="worktree-carry-changes-checkbox"
            accessibilityLabel={
              isEn() ? "Carry uncommitted changes" : "带入当前未提交改动"
            }
            onChange={({ checked }) => carryChanges.set(checked)}
            class="flex-row items-center gap-2 pt-0.5"
            indicatorClass={`w-4 h-4 rounded-[4px] border items-center justify-center ${carryChanges() ? "bg-primary border-primary" : "bg-background border-outline"}`}
            indicator={
              <If when={carryChanges()}>
                <ToneIcon name="check" size={11} class="tint-primary-foreground" />
              </If>
            }
          >
            <Text class="text-xs text-ink-secondary">
              {isEn() ? "Carry uncommitted changes" : "带入当前未提交改动"}
            </Text>
          </Checkbox>
        </View>

        {/* Disk Usage Summary & One-Click Clean Orphan Worktrees Bar */}
        <If
          when={Boolean(
            scanReport() &&
              (scanReport()!.totalDiskBytes > 0 || cleanableEntries().length > 0),
          )}
        >
          <View
            testID="worktree-health-summary"
            style={G2}
            class="rounded-[16px] bg-surface px-3 py-2 flex-row items-center justify-between gap-2 flex-wrap"
          >
            <View class="flex-row items-center gap-2 min-w-0">
              <Text class="text-xs text-ink-secondary">
                {isEn() ? "Worktree disk usage" : "工作树磁盘占用"}
              </Text>
              <Text
                testID="worktree-total-disk-bytes"
                class="text-xs font-mono font-medium text-foreground tabular-nums"
              >
                {formatDiskBytes(scanReport()?.totalDiskBytes ?? 0)}
              </Text>
            </View>
            <If when={cleanableEntries().length > 0}>
              <ToneButton
                variant="ghost"
                size="sm"
                testID="worktree-clean-orphans-btn"
                label={
                  isEn()
                    ? `Clean Orphan Worktrees (${cleanableEntries().length})`
                    : `清理孤儿工作树 (${cleanableEntries().length})`
                }
                onPress={() => cleanOrphansDialogOpen.set(true)}
              />
            </If>
          </View>
        </If>

        <If
          when={props.store.worktrees().length > 0 || orphanEntries().length > 0}
          else={<ToneEmpty title={t("agent.worktree.empty")} />}
        >
          <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
            <Each of={props.store.worktrees()} key={(wt) => wt.threadId}>
              {(wt, idx) => {
                const health = () => findScanEntry(wt().threadId);
                const status = (): WorktreeHealthStatus =>
                  health()?.status ?? (wt().prunable ? "prunable" : "ok");
                const badge = () => resolveHealthBadge(status(), isEn());
                const isLast = () =>
                  idx() === props.store.worktrees().length - 1 && orphanEntries().length === 0;
                return (
                  <View
                    class={`px-3 py-2.5 gap-2 ${!isLast() ? "border-b border-border" : ""}`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-sm font-medium text-foreground truncate">
                          {wt().branch}
                        </Text>
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {wt().worktreePath}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <If when={Boolean(health() && health()!.diskBytes > 0)}>
                          <Text
                            testID={`worktree-disk-${wt().threadId}`}
                            class="text-xs font-mono text-ink-tertiary tabular-nums"
                          >
                            {formatDiskBytes(health()!.diskBytes)}
                          </Text>
                        </If>
                        <View testID={`worktree-status-${wt().threadId}`}>
                          <ToneBadge label={badge().label} tone={badge().tone} />
                        </View>
                        <If when={Boolean(wt().dirty)}>
                          <ToneBadge label={t("agent.worktree.dirty")} tone="warning" />
                        </If>
                      </View>
                    </View>
                    <If when={Boolean(health()?.occupiedBy)}>
                      <View
                        testID={`worktree-occupied-${wt().threadId}`}
                        class="flex-row items-center gap-1.5"
                      >
                        <ToneIcon name="alert-circle" size={12} class="tint-ink-secondary shrink-0" />
                        <Text class="text-xs text-ink-secondary truncate">
                          {health()?.occupiedBy}
                        </Text>
                      </View>
                    </If>
                    <View class="flex-row items-center justify-end gap-1.5">
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        label={t("agent.worktree.viewDiff")}
                        onPress={() => {
                          void props.store.loadDiff(wt().threadId, null);
                          props.onOpenDiff?.();
                        }}
                      />
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        label={t("agent.worktree.openTerminal")}
                        testID={`worktree-open-term-${wt().threadId}`}
                        onPress={() => {
                          props.store.openWorktreeInTerminal(wt().worktreePath);
                          props.onOpenTerminal?.(wt().worktreePath);
                        }}
                      />
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        testID={`worktree-remove-${wt().threadId}`}
                        label={t("common.remove")}
                        onPress={() => void openRemoveDialog(wt())}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>

            {/* Discovered Orphan Leftover Worktree Directories */}
            <Each of={orphanEntries()} key={(entry) => `orphan:${entry.threadId}`}>
              {(entry, idx) => {
                const badge = () => resolveHealthBadge(entry().status, isEn());
                return (
                  <View
                    testID={`worktree-orphan-${entry().threadId}`}
                    class={`px-3 py-2.5 gap-1.5 ${idx() < orphanEntries().length - 1 ? "border-b border-border" : ""}`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-sm font-medium text-foreground truncate">
                          {entry().threadId}
                        </Text>
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {entry().path}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                          {formatDiskBytes(entry().diskBytes)}
                        </Text>
                        <ToneBadge label={badge().label} tone={badge().tone} />
                      </View>
                    </View>
                    <If when={Boolean(entry().occupiedBy)}>
                      <Text class="text-xs text-ink-secondary truncate">
                        {entry().occupiedBy}
                      </Text>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        {/* ZC-22: Render usage limits ONLY when valid non-empty quota entries exist */}
        <If when={visibleUsageLimits().length > 0}>
          <View
            testID="worktree-usage-limits-card"
            style={G2}
            class="rounded-[16px] bg-surface p-3 gap-2"
          >
            <Text class="text-xs font-medium text-ink-secondary">{t("agent.worktree.quota")}</Text>
            <Each
              of={visibleUsageLimits()}
              key={(u) => `${u.provider}-${u.profileId ?? u.windowLabel ?? "default"}`}
            >
              {(usage) => (
                <View
                  testID={`usage-limit-${usage().provider}`}
                  class="flex-row items-center justify-between gap-2"
                >
                  <View class="flex-row items-center gap-2 flex-1 min-w-0">
                    <EngineIcon engineId={usage().provider} size={14} />
                    <Text class="text-xs text-foreground truncate">{usage().provider}</Text>
                    <If when={Boolean(usage().windowLabel)}>
                      <Text class="text-xs text-ink-tertiary truncate">
                        {usage().windowLabel}
                      </Text>
                    </If>
                  </View>
                  <Text class="text-xs text-ink-secondary tabular-nums shrink-0">
                    {formatUsageDisplay(usage())}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={props.store.fallbackProfiles().length > 0}>
          <View
            testID="worktree-fallback-card"
            style={G2}
            class="rounded-[16px] bg-surface p-3 gap-2"
          >
            <Text class="text-xs font-medium text-ink-secondary">
              {t("agent.worktree.fallback")}
            </Text>
            <Each of={props.store.fallbackProfiles()} key={(p) => p.id}>
              {(profile) => {
                const badge = () => resolveFallbackStatus(profile());
                const label = () =>
                  profile().label ||
                  profile().name ||
                  profile().engine ||
                  profile().provider ||
                  profile().id;
                return (
                  <View
                    testID={`fallback-profile-${profile().id}`}
                    class="flex-row items-center justify-between gap-2"
                  >
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <EngineIcon
                        engineId={profile().engine ?? profile().provider ?? "space:default"}
                        size={14}
                      />
                      <Text class="text-xs font-medium text-foreground truncate">{label()}</Text>
                      <If when={Boolean(profile().model)}>
                        <Text class="text-xs font-mono text-ink-tertiary truncate">
                          {profile().model}
                        </Text>
                      </If>
                    </View>
                    <ToneBadge label={badge().label} tone={badge().tone} />
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>

      {/* Remove Worktree Confirmation Dialog with Active Run/PTY Removal Gate Warning */}
      <ToneDialog
        open={Boolean(cleanupTarget())}
        role="alertdialog"
        testID="worktree-remove-dialog"
        title={t("agent.worktree.removeTitle")}
        description={t("agent.worktree.removeDesc", { branch: cleanupTarget()?.branch ?? "" })}
        onClose={() => {
          cleanupTarget.set(null);
          removalGateWarning.set(null);
        }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => {
                cleanupTarget.set(null);
                removalGateWarning.set(null);
              }}
            />
            <ToneButton
              variant="danger"
              testID="worktree-remove-confirm-btn"
              disabled={checkingGate() || Boolean(removalGateWarning())}
              label={t("agent.worktree.confirmRemove")}
              onPress={() => {
                const target = cleanupTarget();
                cleanupTarget.set(null);
                removalGateWarning.set(null);
                if (target) {
                  void props.store
                    .cleanupWorktree(target.threadId, Boolean(target.dirty))
                    .then(() => refreshHealthScan());
                }
              }}
            />
          </>
        }
      >
        <If when={Boolean(removalGateWarning())}>
          <View
            testID="worktree-removal-gate-warning"
            class="rounded-md bg-panel border border-destructive p-3 flex-row items-start gap-2"
          >
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <View class="flex-1 gap-0.5">
              <Text class="text-xs font-medium text-destructive">
                {isEn()
                  ? "Removal blocked: worktree is currently in use"
                  : "无法删除：当前工作树正在被占用"}
              </Text>
              <Text class="text-xs text-ink-secondary">{removalGateWarning() ?? ""}</Text>
            </View>
          </View>
        </If>
      </ToneDialog>

      {/* Clean Orphan Worktrees Confirmation Dialog (ToneDialog, zero native confirm) */}
      <ToneDialog
        open={cleanOrphansDialogOpen()}
        role="alertdialog"
        testID="worktree-clean-orphans-dialog"
        title={isEn() ? "Clean orphan worktrees?" : "确认清理孤儿工作树？"}
        description={
          isEn()
            ? `Prune stale Git metadata and remove ${cleanableEntries().length} orphan/prunable directory(ies) (${formatDiskBytes(totalOrphanBytes())}). Active runs or PTY sessions are automatically skipped.`
            : `将修剪过期 Git 元数据并删除 ${cleanableEntries().length} 个孤儿/可修剪目录（预计释放 ${formatDiskBytes(totalOrphanBytes())}）。正在运行中的任务或终端会自动跳过。`
        }
        onClose={() => {
          if (!cleaningOrphans()) cleanOrphansDialogOpen.set(false);
        }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              size="sm"
              testID="worktree-clean-orphans-cancel-btn"
              disabled={cleaningOrphans()}
              label={t("common.cancel")}
              onPress={() => cleanOrphansDialogOpen.set(false)}
            />
            <ToneButton
              variant="danger"
              size="sm"
              testID="worktree-clean-orphans-confirm-btn"
              busy={cleaningOrphans()}
              disabled={cleaningOrphans()}
              label={isEn() ? "Clean orphans" : "确认清理"}
              onPress={() => void handleConfirmCleanOrphans()}
            />
          </>
        }
      />
    </View>
  );
}
