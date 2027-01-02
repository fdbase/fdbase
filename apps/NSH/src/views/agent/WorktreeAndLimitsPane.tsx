/**
 * WorktreeInspectorPane — Real Git Worktree lifecycle management (ZC-24):
 * - Create with `carryChanges` toggle & `.worktreeinclude` copy
 * - `worktreeAudit` disk usage & orphan/prunable health badges
 * - One-click `worktreeCleanupOrphans` & occupied worktree removal guard
 * - Preserves `usageLimits` & `fallbackProfiles` status cards.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import type { FallbackProfile, UsageLimitInfo, WorktreeInfo } from "../../lib/types";
import {
  EngineIcon,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import { G2 } from "./motionPresets";

function formatDiskBytes(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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

type FallbackProfileWithRecovery = FallbackProfile & {
  recovered?: boolean;
  recoveredAt?: string | null;
};

function isProfileRecovered(profile: FallbackProfileWithRecovery): boolean {
  return (
    profile.enabled !== false &&
    profile.healthState !== "auth_blocked" &&
    profile.healthState !== "quota_cooldown" &&
    profile.recovered === true
  );
}

function resolveFallbackStatus(profile: FallbackProfileWithRecovery): {
  label: string;
  tone: "neutral" | "success" | "warning" | "danger";
  recovered: boolean;
} {
  if (profile.enabled === false) {
    return { label: t("agent.worktree.fallbackDisabled"), tone: "neutral", recovered: false };
  }
  if (profile.healthState === "auth_blocked") {
    return { label: t("agent.worktree.fallbackBlocked"), tone: "danger", recovered: false };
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
      recovered: false,
    };
  }
  if (isProfileRecovered(profile)) {
    return { label: "Recovered", tone: "success", recovered: true };
  }
  return { label: t("agent.worktree.fallbackHealthy"), tone: "success", recovered: false };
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
  const cleanupTarget = signal<WorktreeInfo | null>(null);

  const auditByThread = computed(() => {
    const map = new Map<string, { status: string; diskBytes: number }>();
    const report = props.store.worktreeAudit();
    if (!report) return map;
    for (const entry of report.entries) {
      map.set(entry.threadId, { status: entry.status, diskBytes: entry.diskBytes });
    }
    return map;
  });

  const pickRepoFolder = async () => {
    try {
      const picked = await FileDialog.openFolder();
      if (picked) {
        await nativeBridge.trustGrant(picked, "standard").catch(() => undefined);
        repoInput.set(picked);
        props.store.repoRoot.set(picked);
        await Promise.all([
          props.store.loadWorktrees(),
          props.store.auditWorktrees(),
          props.store.loadDiff(null, null),
        ]);
      }
    } catch {
      // ignore cancelled or unavailable dialog
    }
  };

  const handleCreate = async () => {
    const id = newThreadId().trim();
    if (!id) return;
    const root = repoInput().trim();
    if (root) props.store.repoRoot.set(root);
    await props.store.createWorktree(id, undefined, carryChanges());
    newThreadId.set("");
  };

  return (
    <View class="flex-1 bg-background flex-col min-h-0">
      <Scroll class="flex-1" contentClass="p-3 gap-3">
        <View style={G2} class="rounded-lg bg-surface p-3 gap-2.5">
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
                void props.store.auditWorktrees();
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
              label={t("common.create")}
              testID="worktree-create-btn"
              onPress={() => void handleCreate()}
            />
          </View>

          <View class="flex-row items-center justify-between gap-2 pt-0.5">
            <Text class="text-base text-ink-secondary">{t("agent.worktree.carryChanges")}</Text>
            <ToneSwitch
              checked={carryChanges()}
              accessibilityLabel={t("agent.worktree.carryChanges")}
              testID="worktree-carry-changes-switch"
              onChange={(v) => carryChanges.set(v)}
            />
          </View>
        </View>

        {/* Audit & Orphan Cleanup Bar (ZC-24) */}
        <If when={Boolean(props.store.repoRoot().trim())}>
          <View
            testID="worktree-audit-card"
            style={G2}
            class="rounded-lg bg-surface p-3 gap-2"
          >
            <View class="flex-row items-center justify-between gap-2 flex-wrap">
              <View class="flex-row items-center gap-2">
                <Text class="text-base font-medium text-ink-secondary">
                  {t("agent.worktree.audit")}
                </Text>
                <If when={Boolean(props.store.worktreeAudit())}>
                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                    {t("agent.worktree.diskUsage", {
                      size: formatDiskBytes(props.store.worktreeAudit()?.managedDiskBytes ?? 0),
                    })}
                  </Text>
                </If>
              </View>
              <View class="flex-row items-center gap-1.5">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("common.refresh")}
                  busy={props.store.loadingWorktreeAudit()}
                  testID="worktree-audit-refresh-btn"
                  onPress={() => void props.store.auditWorktrees()}
                />
                <If
                  when={
                    (props.store.worktreeAudit()?.orphanCount ?? 0) > 0 ||
                    (props.store.worktreeAudit()?.prunableCount ?? 0) > 0
                  }
                >
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    label={t("agent.worktree.cleanupOrphans")}
                    testID="worktree-cleanup-orphans-btn"
                    onPress={() => void props.store.cleanupOrphanWorktrees()}
                  />
                </If>
              </View>
            </View>
          </View>
        </If>

        <If
          when={props.store.worktrees().length > 0}
          else={<ToneEmpty title={t("agent.worktree.empty")} />}
        >
          <View style={G2} class="rounded-lg bg-surface overflow-hidden">
            <Each of={props.store.worktrees()} key={(wt) => wt.threadId}>
              {(wt, idx) => {
                const auditMeta = () => auditByThread().get(wt().threadId);
                return (
                  <View
                    class={`px-3 py-2.5 gap-2 ${
                      idx() < props.store.worktrees().length - 1 ? "border-b border-border" : ""
                    }`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-base font-medium text-foreground truncate">
                          {wt().branch}
                        </Text>
                        <Text class="text-sm font-mono text-ink-tertiary truncate">
                          {wt().worktreePath}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <If when={Boolean(auditMeta()?.diskBytes)}>
                          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                            {formatDiskBytes(auditMeta()?.diskBytes)}
                          </Text>
                        </If>
                        <If when={auditMeta()?.status === "orphan_leftover"}>
                          <ToneBadge label={t("agent.worktree.orphanBadge")} tone="danger" />
                        </If>
                        <If when={auditMeta()?.status === "prunable" || Boolean(wt().prunable)}>
                          <ToneBadge label={t("agent.worktree.prunableBadge")} tone="warning" />
                        </If>
                        <If when={Boolean(wt().dirty)}>
                          <ToneBadge label={t("agent.worktree.dirty")} tone="warning" />
                        </If>
                      </View>
                    </View>
                    <View class="flex-row items-center justify-end gap-1.5 flex-wrap">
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
                        label={t("common.remove")}
                        testID={`worktree-remove-${wt().threadId}`}
                        onPress={() => cleanupTarget.set(wt())}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={props.store.usageLimits().length > 0}>
          <View
            testID="worktree-usage-limits-card"
            style={G2}
            class="rounded-lg bg-surface p-3 gap-2"
          >
            <Text class="text-base font-medium text-ink-secondary">{t("agent.worktree.quota")}</Text>
            <Each
              of={props.store.usageLimits()}
              key={(u) => `${u.provider}-${u.profileId ?? u.windowLabel ?? "default"}`}
            >
              {(usage) => (
                <View
                  testID={`usage-limit-${usage().provider}`}
                  class="flex-row items-center justify-between gap-2"
                >
                  <View class="flex-row items-center gap-2 flex-1 min-w-0">
                    <EngineIcon engineId={usage().provider} size={14} />
                    <Text class="text-base text-foreground truncate">{usage().provider}</Text>
                    <If when={Boolean(usage().windowLabel)}>
                      <Text class="text-sm text-ink-tertiary truncate">
                        {usage().windowLabel}
                      </Text>
                    </If>
                  </View>
                  <Text class="text-sm text-ink-secondary tabular-nums shrink-0">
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
            class="rounded-lg bg-surface p-3 gap-2"
          >
            <Text class="text-base font-medium text-ink-secondary">
              {t("agent.worktree.fallback")}
            </Text>
            <Each of={props.store.fallbackProfiles()} key={(p) => p.id}>
              {(profile) => {
                const prof = () => profile() as FallbackProfileWithRecovery;
                const badge = () => resolveFallbackStatus(prof());
                const label = () =>
                  prof().label ||
                  prof().name ||
                  prof().engine ||
                  prof().provider ||
                  prof().id;
                const targetEngineId = () => prof().engine ?? prof().provider ?? "";
                const handleSwitchBack = () => {
                  const eng = targetEngineId().trim();
                  if (!eng) return;
                  const selector = eng.includes(":") ? eng : `harness:${eng}`;
                  props.store.selectEngine(selector);
                  void props.store.loadLimitsAndFallback();
                };
                return (
                  <View
                    testID={`fallback-profile-${prof().id}`}
                    class="flex-row items-center justify-between gap-2"
                  >
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <If when={badge().recovered}>
                        <View
                          testID={`fallback-recovered-dot-${prof().id}`}
                          class="w-2 h-2 rounded-full bg-emerald-500 shrink-0"
                        />
                      </If>
                      <EngineIcon
                        engineId={prof().engine ?? prof().provider ?? "space:default"}
                        size={14}
                      />
                      <Text class="text-base font-medium text-foreground truncate">{label()}</Text>
                      <If when={Boolean(prof().model)}>
                        <Text class="text-sm font-mono text-ink-tertiary truncate">
                          {prof().model}
                        </Text>
                      </If>
                    </View>
                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <ToneBadge label={badge().label} tone={badge().tone} />
                      <If when={badge().recovered && Boolean(targetEngineId())}>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          label="Switch back"
                          testID={`fallback-switch-back-${prof().id}`}
                          onPress={handleSwitchBack}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>

      <ToneDialog
        open={Boolean(cleanupTarget())}
        role="alertdialog"
        title={t("agent.worktree.removeTitle")}
        description={t("agent.worktree.removeDesc", { branch: cleanupTarget()?.branch ?? "" })}
        onClose={() => cleanupTarget.set(null)}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => cleanupTarget.set(null)}
            />
            <ToneButton
              variant="danger"
              label={t("agent.worktree.confirmRemove")}
              onPress={() => {
                const target = cleanupTarget();
                cleanupTarget.set(null);
                if (target) {
                  void props.store.cleanupWorktree(target.threadId, Boolean(target.dirty));
                }
              }}
            />
          </>
        }
      />
    </View>
  );
}
