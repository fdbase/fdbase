/**
 * HarnessSettingsPane — ZC-23 & ZC-30 Local CLI Harness Diagnostics, Custom ACP CRUD,
 * Own-Memory Isolation Risk Card, and Enterprise Policy Lock surfacing.
 *
 * Security invariants:
 * - NEVER silently executes CLI install/upgrade commands (only provides Copy Fix Command).
 * - Explicitly surfaces `allowLocalCli: false` / `allowLocalLlm: false` enterprise policy locks.
 * - Explicitly distinguishes Claude BYOK (`ANTHROPIC_API_KEY`) without OAuth reuse.
 */
import { cleanup, Clipboard, effect, type JSX, signal, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServer, pushToast } from "../../lib/store";
import type {
  DiscoveredCliAgent,
  HarnessAgentInfo,
  LocalIntelligenceDiscoveryResult,
} from "../../lib/types";
import {
  EngineIcon,
  G2,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
} from "../../ui";
import {
  type HarnessOwnMemoryDescriptor,
  type HarnessOwnMemoryMode,
  settingsApiCompat,
} from "./settingsApiCompat";
import { st } from "./settingsI18n";
import { highlightedSettingAnchor } from "./settingsSearchIndex";

export type HarnessHealthStatus =
  | "ready"
  | "outdated"
  | "auth_missing"
  | "not_installed";

export interface HarnessDiagnosticItem {
  id: string;
  name: string;
  tier: "L1" | "L2" | "L3";
  command: string;
  available: boolean;
  version: string | null;
  minSupportedVersion: string | null;
  healthStatus: HarnessHealthStatus;
  remediationCommand: string | null;
  isClaudeByok: boolean;
  removable: boolean;
}

const BUILTIN_IDS = new Set(["claude", "codex", "gemini", "opencode", "zeroclaw"]);

const DEFAULT_CLI_SPECS: Record<
  string,
  { minVersion: string; installCmd: string; upgradeCmd: string }
> = {
  claude: {
    minVersion: "1.0.0",
    installCmd: "npm install -g @anthropic-ai/claude-code",
    upgradeCmd: "npm update -g @anthropic-ai/claude-code",
  },
  codex: {
    minVersion: "0.1.0",
    installCmd: "npm install -g @openai/codex",
    upgradeCmd: "npm update -g @openai/codex",
  },
  gemini: {
    minVersion: "0.1.0",
    installCmd: "npm install -g @google/gemini-cli",
    upgradeCmd: "npm update -g @google/gemini-cli",
  },
  opencode: {
    minVersion: "0.1.0",
    installCmd: "brew install opencode",
    upgradeCmd: "brew upgrade opencode",
  },
};

export function compareLooseSemver(
  actual: string | null | undefined,
  minimum: string | null | undefined,
): number {
  if (!actual || !minimum) return 0;
  const parse = (v: string) => {
    const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = parse(actual);
  const b = parse(minimum);
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function deriveHarnessDiagnostic(
  harness: HarnessAgentInfo,
  discovered?: DiscoveredCliAgent & {
    health_status?: HarnessHealthStatus;
    min_supported_version?: string | null;
    remediation_command?: string | null;
  },
): HarnessDiagnosticItem {
  const key = harness.id.toLowerCase();
  const spec = DEFAULT_CLI_SPECS[key];
  const available = harness.available || Boolean(discovered?.available);
  const version = harness.version ?? discovered?.version ?? null;
  const minSupportedVersion =
    discovered?.min_supported_version ?? spec?.minVersion ?? null;

  let healthStatus: HarnessHealthStatus =
    discovered?.health_status ?? "ready";
  if (!discovered?.health_status) {
    if (!available) {
      healthStatus = "not_installed";
    } else if (
      minSupportedVersion &&
      version &&
      compareLooseSemver(version, minSupportedVersion) < 0
    ) {
      healthStatus = "outdated";
    } else if (discovered && discovered.auth_ready === false) {
      healthStatus = "auth_missing";
    } else {
      healthStatus = "ready";
    }
  }

  let remediationCommand: string | null =
    discovered?.remediation_command ?? null;
  if (!remediationCommand) {
    if (healthStatus === "not_installed" && spec) {
      remediationCommand = spec.installCmd;
    } else if (healthStatus === "outdated" && spec) {
      remediationCommand = spec.upgradeCmd;
    } else if (healthStatus === "auth_missing" && key === "claude") {
      remediationCommand = 'export ANTHROPIC_API_KEY="sk-ant-..."';
    }
  }

  return {
    id: harness.id,
    name: harness.name,
    tier: harness.tier,
    command: harness.command,
    available,
    version,
    minSupportedVersion,
    healthStatus,
    remediationCommand,
    isClaudeByok: key === "claude",
    removable: !BUILTIN_IDS.has(key),
  };
}

export function HarnessSettingsPane(): JSX.Element {
  const harnesses = signal<HarnessAgentInfo[]>([]);
  const discovery = signal<LocalIntelligenceDiscoveryResult | null>(null);
  const ownMemory = signal<HarnessOwnMemoryDescriptor>({
    mode: "FdbaseManaged",
    shared_risk: false,
  });
  const rescanning = signal(false);
  const rescanBanner = signal<string | null>(null);

  // Custom ACP CRUD dialog signals
  const registerOpen = signal(false);
  const customId = signal("");
  const customName = signal("");
  const customCommand = signal("");
  const customArgs = signal("");
  const customTier = signal<"L1" | "L2" | "L3">("L1");
  const savingCustom = signal(false);
  const formError = signal<string | null>(null);
  const removeTarget = signal<HarnessDiagnosticItem | null>(null);
  const removing = signal(false);

  let rescanTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (rescanTimer) clearTimeout(rescanTimer);
  });

  const policyBlocksCli = () => activeServer()?.allowLocalCli === false;
  const policyBlocksLlm = () => activeServer()?.allowLocalLlm === false;

  const loadAll = async (force = false) => {
    const [hList, disc, mem] = await Promise.all([
      nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
      nativeBridge.nodeDiscover(force).catch(() => null),
      settingsApiCompat.harnessOwnMemoryDescribe(),
    ]);
    harnesses.set(Array.isArray(hList) ? hList : []);
    if (disc) discovery.set(disc);
    ownMemory.set(mem);
  };

  let initialized = false;
  effect(() => {
    if (initialized) return;
    initialized = true;
    void loadAll(false);
  });

  const diagnosticItems = (): HarnessDiagnosticItem[] => {
    const discMap = new Map<string, DiscoveredCliAgent>();
    for (const c of discovery()?.cli_agents ?? []) {
      discMap.set(c.id.toLowerCase(), c);
    }
    return harnesses().map((h) =>
      deriveHarnessDiagnostic(h, discMap.get(h.id.toLowerCase())),
    );
  };

  const handleForceRescan = async () => {
    if (rescanning()) return;
    rescanning.set(true);
    try {
      await loadAll(true);
      rescanBanner.set(st("harness.rescanDone", { count: harnesses().length }));
      if (rescanTimer) clearTimeout(rescanTimer);
      rescanTimer = setTimeout(() => {
        rescanBanner.set(null);
      }, 3000);
    } finally {
      rescanning.set(false);
    }
  };

  const handleCopyRemediation = async (cmd: string) => {
    try {
      await Clipboard.writeText(cmd);
    } catch {
      // headless fallback
    }
    pushToast({
      title: st("harness.copiedFixCmd"),
      description: cmd,
      severity: "success",
    });
  };

  const handleMemoryModeChange = async (next: HarnessOwnMemoryMode) => {
    const updated = await settingsApiCompat.harnessOwnMemorySetMode(next);
    ownMemory.set(updated);
  };

  const handleSaveCustomAcp = async () => {
    if (savingCustom()) return;
    const id = customId().trim();
    const name = customName().trim();
    const command = customCommand().trim();
    if (!id || !name || !command) {
      formError.set(t("settings.ai.engines.saveFailed"));
      return;
    }
    const args = customArgs()
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    savingCustom.set(true);
    formError.set(null);
    try {
      await nativeBridge.harnessUpsertAgent({
        id,
        name,
        command,
        args: args.length > 0 ? args : undefined,
        tier: customTier(),
      });
      registerOpen.set(false);
      pushToast({
        title: t("settings.ai.engines.savedToast", { name }),
        severity: "success",
      });
      await loadAll(false);
    } catch (err) {
      formError.set(err instanceof Error ? err.message : String(err));
    } finally {
      savingCustom.set(false);
    }
  };

  const handleConfirmRemove = async () => {
    const target = removeTarget();
    if (!target || removing()) return;
    removing.set(true);
    try {
      await nativeBridge.harnessRemoveAgent(target.id);
      removeTarget.set(null);
      pushToast({
        title: t("settings.ai.engines.removedToast", { name: target.name }),
        severity: "success",
      });
      await loadAll(false);
    } finally {
      removing.set(false);
    }
  };

  const memoryOptions = (): ToneSegmentedItem<HarnessOwnMemoryMode>[] => [
    { value: "FdbaseManaged", label: st("harness.memory.FdbaseManaged") },
    { value: "HarnessOwn", label: st("harness.memory.HarnessOwn") },
    { value: "BothWarned", label: st("harness.memory.BothWarned") },
  ];

  const tierItems: ToneSegmentedItem<"L1" | "L2" | "L3">[] = [
    { value: "L1", label: "L1 (ACP)" },
    { value: "L2", label: "L2" },
    { value: "L3", label: "L3" },
  ];

  const healthBadge = (status: HarnessHealthStatus) => {
    switch (status) {
      case "ready":
        return { label: st("harness.status.ready"), tone: "success" as const };
      case "outdated":
        return { label: st("harness.status.outdated"), tone: "warning" as const };
      case "auth_missing":
        return { label: st("harness.status.auth_missing"), tone: "warning" as const };
      case "not_installed":
        return { label: st("harness.status.not_installed"), tone: "neutral" as const };
    }
  };

  return (
    <View
      testID="harness-settings-pane"
      class={`gap-5 rounded-[14px] ${
        highlightedSettingAnchor() === "harness-settings-pane"
          ? "ring-2 ring-primary p-1"
          : ""
      }`}
    >
      {/* Header Row */}
      <View class="flex-row items-center justify-between gap-4">
        <Text class="text-2xl font-semibold text-foreground">
          {st("harness.title")}
        </Text>
        <View class="flex-row items-center gap-2 shrink-0">
          <ToneButton
            variant="secondary"
            size="sm"
            label={st("harness.rescanBtn")}
            busy={rescanning()}
            testID="harness-rescan-btn"
            onPress={() => void handleForceRescan()}
          />
          <ToneButton
            variant="primary"
            size="sm"
            label={t("settings.ai.engines.addCustom")}
            disabled={policyBlocksCli()}
            testID="harness-add-acp-btn"
            onPress={() => {
              customId.set("");
              customName.set("");
              customCommand.set("");
              customArgs.set("--acp");
              customTier.set("L1");
              formError.set(null);
              registerOpen.set(true);
            }}
          />
        </View>
      </View>

      {/* ZC-30: Explicit Enterprise Policy Lock Banner */}
      <If when={policyBlocksCli() || policyBlocksLlm()}>
        <View
          style={G2}
          testID="harness-policy-lock-banner"
          class="rounded-[12px] bg-warning/10 border border-warning/30 px-4 py-3 gap-1"
        >
          <View class="flex-row items-center gap-2">
            <ToneIcon name="lock" size={14} class="tint-attention" />
            <Text class="text-xs font-semibold text-attention">
              {st("scope.policyLockedTitle")}
            </Text>
          </View>
          <If when={policyBlocksCli()}>
            <Text class="text-xs text-foreground">{st("scope.policyLockedCli")}</Text>
          </If>
          <If when={policyBlocksLlm()}>
            <Text class="text-xs text-foreground">{st("scope.policyLockedLlm")}</Text>
          </If>
        </View>
      </If>

      <If when={Boolean(rescanBanner())}>
        <View
          style={G2}
          testID="harness-rescan-feedback"
          class="rounded-[10px] bg-tint-group border border-border px-3.5 py-2"
        >
          <Text class="text-xs text-foreground">{rescanBanner()}</Text>
        </View>
      </If>

      {/* CLI Harnesses & SemVer Diagnostics */}
      <View
        style={G2}
        class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
      >
        <Each of={diagnosticItems()} key={(item) => item.id}>
          {(item, idx) => {
            const badge = () => healthBadge(item().healthStatus);
            return (
              <View
                testID={`harness-diag-row-${item().id}`}
                class={`px-4 py-3 gap-2 ${idx() > 0 ? "border-t border-border" : ""}`}
              >
                <View class="flex-row items-center justify-between gap-3">
                  <View class="flex-1 min-w-0 flex-row items-center gap-3">
                    <EngineIcon engineId={item().id} size={18} />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center flex-wrap gap-1.5">
                        <Text class="text-sm font-medium text-foreground">
                          {item().name}
                        </Text>
                        <ToneBadge label={item().tier} tone="neutral" />
                        <ToneBadge label={badge().label} tone={badge().tone} />
                      </View>
                      <View class="flex-row items-center gap-2 flex-wrap">
                        <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                          {item().version
                            ? `v${(item().version ?? "").replace(/^v/i, "")}`
                            : "—"}
                          {item().minSupportedVersion
                            ? ` (min >= ${item().minSupportedVersion})`
                            : ""}
                        </Text>
                        <Text class="text-xs font-mono text-ink-tertiary truncate max-w-[260px]">
                          {item().command}
                        </Text>
                      </View>
                    </View>
                  </View>

                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <If when={Boolean(item().remediationCommand)}>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        label={st("harness.copyFixCmd")}
                        testID={`harness-copy-fix-${item().id}`}
                        onPress={() =>
                          void handleCopyRemediation(item().remediationCommand!)
                        }
                      />
                    </If>
                    <If when={item().removable}>
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        label={t("common.remove")}
                        testID={`harness-remove-${item().id}`}
                        onPress={() => removeTarget.set(item())}
                      />
                    </If>
                  </View>
                </View>

                <If when={item().isClaudeByok}>
                  <Text class="text-xs text-ink-secondary pl-7">
                    {st("harness.byokNotice")}
                  </Text>
                </If>
              </View>
            );
          }}
        </Each>
      </View>

      {/* Own Memory Isolation Mode & shared_risk Card */}
      <View class="gap-2">
        <Text class="text-xs font-medium text-ink-tertiary px-1">
          {st("harness.memorySection")}
        </Text>
        <View
          style={G2}
          class="rounded-[12px] bg-tint-group border border-border p-4 gap-3"
        >
          <ToneSegmented
            size="sm"
            items={memoryOptions()}
            value={() => ownMemory().mode}
            accessibilityLabel={st("harness.memorySection")}
            testID="harness-own-memory-segmented"
            onChange={(next) => void handleMemoryModeChange(next)}
          />

          <If when={ownMemory().shared_risk || ownMemory().mode !== "FdbaseManaged"}>
            <View
              style={G2}
              testID="harness-shared-risk-card"
              class="rounded-[10px] bg-warning/10 border border-warning/30 px-3.5 py-2.5 gap-1"
            >
              <View class="flex-row items-center gap-1.5">
                <ToneIcon name="alert-circle" size={14} class="tint-attention" />
                <Text class="text-xs font-semibold text-attention">
                  {st("harness.sharedRiskTitle")}
                </Text>
              </View>
              <Text class="text-xs text-foreground leading-relaxed">
                {st("harness.sharedRiskDesc")}
              </Text>
            </View>
          </If>
        </View>
      </View>

      {/* Custom ACP Registration Dialog */}
      <If when={registerOpen()}>
        <ToneDialog
          open={registerOpen()}
          title={t("settings.ai.engines.dialogTitle")}
          testID="harness-acp-dialog"
          onClose={() => {
            if (!savingCustom()) registerOpen.set(false);
          }}
          footer={
            <>
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                disabled={savingCustom()}
                onPress={() => registerOpen.set(false)}
              />
              <ToneButton
                variant="primary"
                label={t("settings.ai.engines.saveAction")}
                busy={savingCustom()}
                testID="harness-acp-save-btn"
                onPress={() => void handleSaveCustomAcp()}
              />
            </>
          }
        >
          <View class="gap-3">
            <ToneInput
              label={t("settings.ai.engines.fieldId")}
              placeholder="my-acp-agent"
              value={customId()}
              onChange={(v) => customId.set(v)}
            />
            <ToneInput
              label={t("settings.ai.engines.fieldName")}
              placeholder="My ACP Agent"
              value={customName()}
              onChange={(v) => customName.set(v)}
            />
            <ToneInput
              label={t("settings.ai.engines.fieldCommand")}
              placeholder="/usr/local/bin/my-agent"
              value={customCommand()}
              onChange={(v) => customCommand.set(v)}
            />
            <ToneInput
              label={t("settings.ai.engines.fieldArgs")}
              placeholder="--acp"
              value={customArgs()}
              onChange={(v) => customArgs.set(v)}
            />
            <ToneSegmented
              size="sm"
              items={tierItems}
              value={() => customTier()}
              accessibilityLabel={t("settings.ai.engines.fieldTier")}
              onChange={(next) => customTier.set(next)}
            />
            <If when={Boolean(formError())}>
              <Text class="text-xs text-destructive">{formError()}</Text>
            </If>
          </View>
        </ToneDialog>
      </If>

      {/* Remove Confirmation Dialog */}
      <If when={Boolean(removeTarget())}>
        <ToneDialog
          open={Boolean(removeTarget())}
          role="alertdialog"
          title={t("settings.ai.engines.removeTitle")}
          description={t("settings.ai.engines.removeDesc", {
            name: removeTarget()?.name ?? "",
          })}
          onClose={() => {
            if (!removing()) removeTarget.set(null);
          }}
          footer={
            <>
              <ToneButton
                variant="ghost"
                label={t("common.cancel")}
                disabled={removing()}
                onPress={() => removeTarget.set(null)}
              />
              <ToneButton
                variant="danger"
                label={t("settings.ai.engines.removeConfirm")}
                busy={removing()}
                onPress={() => void handleConfirmRemove()}
              />
            </>
          }
        />
      </If>
    </View>
  );
}
