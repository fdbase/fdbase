/**
 * HarnessSettingsPane — Clean Local Engines settings view:
 * - Unified compact engine rows (ZeroClaw pinned first) with click-to-expand details
 * - Progressive disclosure: executable path hidden behind `SettingsHiddenDetail`, deduplicated
 *   remediation command snippet, and on-demand Effective Runtime Inspector sheet
 * - Memory collaboration policy upgraded to 3-column `SettingsOptionCards`
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServer, activeServerId, activeSpaceId, pushToast } from "../../lib/store";
import type {
  CliAgentDiagnostic,
  CliAuthKind,
  CliHealthStatus,
  ConfigEffectScope,
  EffectiveRuntimeSnapshot,
  HarnessAgentInfo,
  OwnMemoryMode,
  ServerProfile,
} from "../../lib/types";
import {
  EngineIcon,
  G2,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneCopyButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSheet,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import {
  SettingsGroupCard,
  SettingsPageHeader,
  SettingsRowIconBadge,
} from "./SettingsPrimitives";
import {
  SettingsHiddenDetail,
  SettingsOptionCards,
  type SettingsOptionCardItem,
} from "./SettingsVisualCards";

export interface HarnessCardModel {
  id: string;
  displayName: string;
  tier: "L1" | "L2" | "L3";
  isBuiltin: boolean;
  isCustomAcp: boolean;
  binary: string;
  protocol: string;
  available: boolean;
  resolvedPath?: string | null;
  version?: string | null;
  parsedSemver?: string | null;
  minSupportedVersion?: string | null;
  isOutdated: boolean;
  healthStatus: CliHealthStatus;
  authReady: boolean;
  authKind: CliAuthKind;
  byokOnlyCompliance: boolean;
  oauthDetectedButBlocked: boolean;
  diagnosticSummary: string;
  remediationCommand?: string | null;
  installCmd?: string;
  upgradeCmd?: string;
  byokEnvHint?: string | null;
}

const L1_ORDER: Record<string, number> = { zeroclaw: 0, claude: 1, codex: 2, pi: 3 };

function isBuiltinZeroClaw(id: string): boolean {
  const norm = id.trim().toLowerCase();
  return norm === "zeroclaw" || norm === "zeroclaw_local" || norm === "zeroclaw-local";
}

/** Merges diagnostics and registry into a deterministic list with built-in ZeroClaw pinned first. */
export function sortHarnessEntries(
  diagnostics: readonly CliAgentDiagnostic[],
  registry: readonly HarnessAgentInfo[],
): HarnessCardModel[] {
  const byId = new Map<string, HarnessCardModel>();
  for (const diag of diagnostics) {
    const builtin = isBuiltinZeroClaw(diag.id);
    const tier: "L1" | "L2" | "L3" = builtin || diag.id in L1_ORDER ? "L1" : "L2";
    byId.set(diag.id, {
      ...diag,
      displayName: diag.displayName || diag.id,
      tier,
      isBuiltin: builtin,
      isCustomAcp: tier !== "L1",
    });
  }
  for (const reg of registry) {
    const existing = byId.get(reg.id);
    const builtin = isBuiltinZeroClaw(reg.id);
    const knownCore = builtin || reg.id in L1_ORDER;
    if (existing) {
      existing.tier = knownCore ? "L1" : reg.tier;
      existing.isCustomAcp = !knownCore && reg.tier !== "L1";
      if (!existing.version && reg.version) existing.version = reg.version;
      continue;
    }
    byId.set(reg.id, {
      id: reg.id,
      displayName: reg.name || reg.id,
      tier: knownCore ? "L1" : reg.tier,
      isBuiltin: builtin,
      isCustomAcp: !knownCore && reg.tier !== "L1",
      binary: reg.command,
      protocol: builtin ? "local" : "acp",
      available: reg.available,
      version: reg.version,
      isOutdated: false,
      healthStatus: reg.available ? "ready" : "not_installed",
      authReady: builtin || reg.available,
      authKind: builtin ? "builtin" : "not_configured",
      byokOnlyCompliance: false,
      oauthDetectedButBlocked: false,
      diagnosticSummary: "",
    });
  }
  if (!byId.has("zeroclaw")) {
    byId.set("zeroclaw", {
      id: "zeroclaw",
      displayName: "ZeroClaw",
      tier: "L1",
      isBuiltin: true,
      isCustomAcp: false,
      binary: "builtin",
      protocol: "local",
      available: true,
      isOutdated: false,
      healthStatus: "ready",
      authReady: true,
      authKind: "builtin",
      byokOnlyCompliance: false,
      oauthDetectedButBlocked: false,
      diagnosticSummary: "",
    });
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
    const rankA = a.id in L1_ORDER ? L1_ORDER[a.id] : a.tier === "L1" ? 10 : 50;
    const rankB = b.id in L1_ORDER ? L1_ORDER[b.id] : b.tier === "L1" ? 10 : 50;
    return rankA !== rankB ? rankA - rankB : a.displayName.localeCompare(b.displayName);
  });
}

/** Validates custom ACP agent input fields before calling `harnessUpsertAgent`. */
export function validateCustomAcpInput(input: { id: string; name: string; command: string }): string | null {
  const id = input.id.trim();
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(id)) {
    return "ID must start with a letter or digit (a-z, 0-9, ., _, -)";
  }
  if (!input.name.trim()) return "Display name is required";
  if (!input.command.trim()) return "Command is required";
  return null;
}

/** Splits CLI arguments by whitespace or newlines while ignoring empty entries. */
export function parseArgsText(raw: string): string[] {
  return raw.split(/[\s\n]+/).map((p) => p.trim()).filter((p) => p.length > 0);
}

/** Returns true if enterprise server policy locks local CLI or local LLM execution. */
export function isLocalCliPolicyLocked(server: ServerProfile | null): boolean {
  return Boolean(server && (server.allowLocalCli === false || server.allowLocalLlm === false));
}

export function formatEffectScopeLabel(scope: ConfigEffectScope): string {
  if (scope === "immediate") return t("settings.runtime.scope.immediate");
  if (scope === "next_turn") return t("settings.runtime.scope.next_turn");
  return t("settings.runtime.scope.reconnect_required");
}

function effectScopeTone(scope: ConfigEffectScope): ToneBadgeTone {
  return scope === "immediate" ? "success" : scope === "next_turn" ? "accent" : "warning";
}

function healthStatusBadge(status: CliHealthStatus): { label: string; tone: ToneBadgeTone } {
  if (status === "ready") return { label: t("settings.harness.status.ready"), tone: "success" };
  if (status === "outdated") return { label: t("settings.harness.status.outdated"), tone: "warning" };
  if (status === "auth_missing") return { label: t("settings.harness.status.auth_missing"), tone: "warning" };
  return { label: t("settings.harness.status.not_installed"), tone: "neutral" };
}

function memoryHubStateLabel(state: EffectiveRuntimeSnapshot["memoryHub"]["state"]): string {
  if (state === "active") return t("settings.runtime.memoryHub.active");
  if (state === "degraded_noop") return t("settings.runtime.memoryHub.degraded_noop");
  if (state === "disabled") return t("settings.runtime.memoryHub.disabled");
  return t("settings.runtime.memoryHub.unbound");
}

function resolveDeduplicatedCommand(card: HarnessCardModel): { label: string; command: string } | null {
  const primary =
    card.remediationCommand?.trim() ||
    (card.healthStatus === "not_installed" ? card.installCmd?.trim() : "") ||
    (card.isOutdated ? card.upgradeCmd?.trim() : "");
  if (primary) {
    return { label: t("settings.harness.remediationTitle"), command: primary };
  }
  const byok =
    card.byokEnvHint?.trim() &&
    (card.healthStatus === "auth_missing" || card.oauthDetectedButBlocked)
      ? card.byokEnvHint.trim()
      : "";
  if (byok) {
    return { label: t("settings.harness.byokHint"), command: byok };
  }
  return null;
}

export function HarnessSettingsPane(props?: { readOnly?: boolean }): JSX.Element {
  const diagnostics = signal<CliAgentDiagnostic[]>([]);
  const registry = signal<HarnessAgentInfo[]>([]);
  const scanning = signal(false);
  const probingId = signal<string | null>(null);
  const expandedId = signal<string | null>(null);
  const ownMemoryMode = signal<OwnMemoryMode>("fdbase_managed");

  // Custom engine form state
  const acpFormOpen = signal(false);
  const editingAcpId = signal<string | null>(null);
  const acpId = signal("");
  const acpName = signal("");
  const acpCommand = signal("");
  const acpArgs = signal("");
  const acpFormError = signal<string | null>(null);
  const savingAcp = signal(false);
  const deleteAcpTarget = signal<HarnessCardModel | null>(null);

  // Effective Runtime Inspector drawer state
  const inspectorOpen = signal(false);
  const inspectEngine = signal("zeroclaw");
  const inspectCwd = signal(".");
  const inspecting = signal(false);
  const runtimeSnapshot = signal<EffectiveRuntimeSnapshot | null>(null);
  const inspectError = signal<string | null>(null);

  const policyLocked = computed(() => isLocalCliPolicyLocked(activeServer()));
  const effectiveReadOnly = computed(() => Boolean(props?.readOnly || policyLocked()));
  const cards = computed(() => sortHarnessEntries(diagnostics(), registry()));

  const loadAll = async (forceRefresh = false) => {
    scanning.set(true);
    try {
      const [diagRes, regList, prefs] = await Promise.all([
        nativeBridge.harnessDiagnostics(forceRefresh).catch(() => ({ updatedAt: "", diagnostics: [], ownMemoryDescriptors: [] })),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
        nativeBridge.appStateGet().catch(() => null),
      ]);
      diagnostics.set(diagRes.diagnostics ?? []);
      registry.set(regList);
      if (prefs?.lastRepoRoot) inspectCwd.set(prefs.lastRepoRoot);
      const savedMode = prefs?.extra?.ownMemoryMode;
      if (savedMode === "fdbase_managed" || savedMode === "harness_own" || savedMode === "both_warned") {
        ownMemoryMode.set(savedMode);
      }
    } finally {
      scanning.set(false);
    }
  };

  effect(() => {
    void activeServerId();
    void loadAll(false);
  });

  const handleOwnMemoryChange = async (mode: OwnMemoryMode) => {
    if (effectiveReadOnly()) return;
    ownMemoryMode.set(mode);
    try {
      const prefs = await nativeBridge.appStateGet().catch(() => null);
      await nativeBridge.appStatePatch({ extra: { ...(prefs?.extra ?? {}), ownMemoryMode: mode } });
    } catch {
      // keep reactive value
    }
  };

  const openAcpForm = (card?: HarnessCardModel) => {
    if (effectiveReadOnly()) return;
    editingAcpId.set(card ? card.id : null);
    acpId.set(card ? card.id : "");
    acpName.set(card ? card.displayName : "");
    acpCommand.set(card ? card.binary : "");
    acpArgs.set("");
    acpFormError.set(null);
    animateAgentLayout(160);
    acpFormOpen.set(true);
  };

  const handleSaveAcp = async () => {
    if (effectiveReadOnly()) return;
    const err = validateCustomAcpInput({ id: acpId(), name: acpName(), command: acpCommand() });
    if (err) return acpFormError.set(err);
    acpFormError.set(null);
    savingAcp.set(true);
    try {
      await nativeBridge.harnessUpsertAgent({
        id: acpId().trim(),
        name: acpName().trim(),
        command: acpCommand().trim(),
        args: parseArgsText(acpArgs()),
        tier: "L2",
      });
      animateAgentLayout(160);
      acpFormOpen.set(false);
      await loadAll(true);
      pushToast({ title: t("common.save"), severity: "success" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      acpFormError.set(msg);
      pushToast({ title: t("common.saveFailed"), description: msg, severity: "danger" });
    } finally {
      savingAcp.set(false);
    }
  };

  const handleDeleteAcpConfirmed = async () => {
    const target = deleteAcpTarget();
    deleteAcpTarget.set(null);
    if (!target || effectiveReadOnly()) return;
    try {
      await nativeBridge.harnessRemoveAgent(target.id);
      animateAgentLayout(160);
      await loadAll(true);
    } catch (e) {
      pushToast({ title: t("common.updateFailed"), description: e instanceof Error ? e.message : String(e), severity: "danger" });
    }
  };

  const handleProbeEngine = async (id: string) => {
    probingId.set(id);
    try {
      await loadAll(true);
    } finally {
      probingId.set(null);
    }
  };

  const runInspectRuntime = async (engineId?: string) => {
    const targetEngine = engineId ?? inspectEngine();
    inspectEngine.set(targetEngine);
    inspectorOpen.set(true);
    inspecting.set(true);
    inspectError.set(null);
    try {
      const snap = await nativeBridge.harnessInspectEffectiveRuntime({
        engine: targetEngine,
        agentId: targetEngine,
        cwd: inspectCwd().trim() || ".",
        ownMemoryMode: ownMemoryMode(),
        spaceId: activeSpaceId(),
      });
      runtimeSnapshot.set(snap);
    } catch (e) {
      inspectError.set(e instanceof Error ? e.message : String(e));
    } finally {
      inspecting.set(false);
    }
  };

  const ownMemoryItems = (): readonly SettingsOptionCardItem<OwnMemoryMode>[] => [
    {
      value: "fdbase_managed",
      title: t("settings.harness.ownMemory.fdbase_managed"),
      icon: "brain",
      testID: "harness-memory-fdbase_managed",
    },
    {
      value: "harness_own",
      title: t("settings.harness.ownMemory.harness_own"),
      icon: "terminal",
      testID: "harness-memory-harness_own",
    },
    {
      value: "both_warned",
      title: t("settings.harness.ownMemory.both_warned"),
      icon: "layers",
      testID: "harness-memory-both_warned",
    },
  ];

  const renderEngineRow = (card: () => HarnessCardModel, isLast: () => boolean) => {
    const status = () => healthStatusBadge(card().healthStatus);
    const expanded = () => expandedId() === card().id;
    const versionText = () => {
      const raw = (card().parsedSemver ?? card().version ?? "").trim();
      if (!raw) return "";
      return raw.startsWith("v") ? raw : `v${raw}`;
    };
    const fixCmd = () => resolveDeduplicatedCommand(card());

    return (
      <View testID={`harness-card-${card().id}`} class={isLast() ? "" : "border-b border-border"}>
        {/* Clean single-line engine row */}
        <Button
          testID={`harness-row-toggle-${card().id}`}
          accessibilityLabel={card().displayName}
          onPress={() => {
            animateAgentLayout(150);
            expandedId.set(expanded() ? null : card().id);
          }}
          class="w-full min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-3 hover:bg-tint-field"
        >
          <View class="flex-row items-center gap-3 flex-1 min-w-0">
            <View class="w-8 h-8 rounded-[8px] bg-tint-field items-center justify-center shrink-0">
              <EngineIcon engineId={card().id} size={17} />
            </View>
            <Text class="text-base font-medium text-foreground truncate">{card().displayName}</Text>
            <If when={Boolean(versionText())}>
              <Text class="text-xs font-mono tabular-nums text-ink-tertiary shrink-0">
                {versionText()}
              </Text>
            </If>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <ToneBadge label={status().label} tone={status().tone} />
            <ToneIcon
              name={expanded() ? "chevron-down" : "chevron-right"}
              size={14}
              class="tint-ink-tertiary"
            />
          </View>
        </Button>

        {/* Progressive disclosure detail body */}
        <If when={expanded()}>
          <View class="px-4 pb-3.5 pt-2.5 border-t border-border bg-background/40 gap-3">
            <If when={card().oauthDetectedButBlocked}>
              <View class="rounded-[8px] bg-warning/12 px-3 py-2 flex-row items-center gap-2">
                <ToneIcon name="alert-circle" size={14} class="tint-attention shrink-0" />
                <Text class="text-sm text-attention flex-1">{t("settings.harness.oauthBlockedWarning")}</Text>
              </View>
            </If>

            <If when={Boolean(fixCmd())}>
              <View class="rounded-[8px] bg-code-bg px-3 py-2 flex-row items-center justify-between gap-2">
                <Text class="text-sm font-mono text-foreground flex-1 truncate">
                  {fixCmd()!.command}
                </Text>
                <ToneCopyButton
                  text={() => fixCmd()?.command ?? ""}
                  label={t("agent.code.copy")}
                  copiedLabel={t("agent.code.copied")}
                  testID={`harness-copy-fix-${card().id}`}
                />
              </View>
            </If>

            <If when={Boolean(card().resolvedPath)}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-tertiary">{t("settings.harness.resolvedPathLabel")}</Text>
                <SettingsHiddenDetail
                  label={card().binary}
                  value={card().resolvedPath ?? ""}
                  testID={`harness-path-${card().id}`}
                />
              </View>
            </If>

            <View class="flex-row items-center justify-end gap-1.5 flex-wrap">
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("settings.compute.probe")}
                busy={probingId() === card().id}
                testID={`harness-probe-acp-${card().id}`}
                onPress={() => void handleProbeEngine(card().id)}
              />
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("settings.runtime.inspect")}
                testID={`harness-inspect-${card().id}`}
                onPress={() => void runInspectRuntime(card().id)}
              />
              <If when={card().isCustomAcp && !effectiveReadOnly()}>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("common.edit")}
                  testID={`harness-edit-acp-${card().id}`}
                  onPress={() => openAcpForm(card())}
                />
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("common.remove")}
                  testID={`harness-remove-acp-${card().id}`}
                  onPress={() => deleteAcpTarget.set(card())}
                />
              </If>
            </View>
          </View>
        </If>
      </View>
    );
  };

  return (
    <View testID="harness-settings-pane" class="gap-5">
      <SettingsPageHeader
        title={t("settings.nav.engines")}
        actions={
          <>
            <ToneButton
              variant="ghost"
              size="icon"
              accessibilityLabel={t("settings.harness.rescan")}
              tooltip={t("settings.harness.rescan")}
              busy={scanning()}
              testID="harness-rescan-btn"
              onPress={() => void loadAll(true)}
            >
              <ToneIcon name="refresh-cw" size={14} />
            </ToneButton>
            <If when={!effectiveReadOnly()}>
              <ToneButton
                variant="primary"
                size="sm"
                label={t("settings.harness.addCustomAcp")}
                testID="harness-add-acp-btn"
                onPress={() => openAcpForm()}
              />
            </If>
          </>
        }
      />

      {/* Enterprise Policy Lock Banner */}
      <If when={policyLocked()}>
        <View testID="harness-policy-lock-banner" style={G2} class="rounded-[12px] bg-warning/12 px-4 py-3 flex-row items-center gap-2.5">
          <ToneIcon name="lock" size={15} class="tint-attention shrink-0" />
          <Text class="text-sm font-medium text-attention flex-1">{t("settings.scope.edgePolicyLocked")}</Text>
        </View>
      </If>

      {/* Custom Engine Create/Edit Form */}
      <If when={acpFormOpen()}>
        <SettingsGroupCard testID="harness-acp-form" class="p-4 gap-3">
          <Text class="text-base font-semibold text-foreground">
            {editingAcpId() ? t("common.edit") : t("settings.harness.addCustomAcp")}
          </Text>
          <View class="flex-row gap-2">
            <ToneInput label="ID" value={acpId()} readonly={Boolean(editingAcpId())} placeholder="my-agent" testID="harness-acp-id-input" class="flex-1" onChange={(v) => acpId.set(v)} />
            <ToneInput label={t("settings.compute.sshLabel")} value={acpName()} placeholder="My Agent" testID="harness-acp-name-input" class="flex-1" onChange={(v) => acpName.set(v)} />
          </View>
          <View class="flex-row gap-2">
            <ToneInput label={t("settings.mcp.commandLabel")} value={acpCommand()} placeholder="npx" testID="harness-acp-cmd-input" class="flex-1" onChange={(v) => acpCommand.set(v)} />
            <ToneInput label={t("settings.mcp.argsLabel")} value={acpArgs()} placeholder="-y @org/agent-acp" testID="harness-acp-args-input" class="flex-1" onChange={(v) => acpArgs.set(v)} />
          </View>
          <If when={Boolean(acpFormError())}>
            <Text class="text-sm text-destructive">{acpFormError()}</Text>
          </If>
          <View class="flex-row items-center justify-end gap-2">
            <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={() => acpFormOpen.set(false)} />
            <ToneButton variant="primary" size="sm" label={t("common.save")} busy={savingAcp()} testID="harness-acp-save-btn" onPress={() => void handleSaveAcp()} />
          </View>
        </SettingsGroupCard>
      </If>

      {/* Unified Compact Engine List */}
      <If when={cards().length > 0} else={<ToneEmpty title={t("settings.harness.empty")} />}>
        <SettingsGroupCard>
          <Each of={cards()} key={(c) => c.id}>
            {(card, idx) => renderEngineRow(card, () => idx() === cards().length - 1)}
          </Each>
        </SettingsGroupCard>
      </If>

      {/* Memory Collaboration Mode (Card + Icon + Title) */}
      <SettingsGroupCard class="p-4 gap-3">
        <View class="flex-row items-center gap-2.5">
          <SettingsRowIconBadge name="brain" />
          <Text class="text-base font-medium text-foreground">{t("settings.harness.ownMemoryTitle")}</Text>
        </View>
        <SettingsOptionCards
          items={ownMemoryItems()}
          value={ownMemoryMode}
          compact={true}
          testID="harness-own-memory-segmented"
          accessibilityLabel={t("settings.harness.ownMemoryTitle")}
          onChange={(mode) => void handleOwnMemoryChange(mode)}
        />
      </SettingsGroupCard>

      {/* Effective Runtime Inspector Sheet (on-demand) */}
      <ToneSheet
        open={inspectorOpen()}
        title={t("settings.runtime.title")}
        widthClass="w-[520px]"
        onClose={() => inspectorOpen.set(false)}
        headerActions={
          <ToneButton variant="ghost" size="sm" label={t("common.refresh")} busy={inspecting()} testID="runtime-inspector-refresh-btn" onPress={() => void runInspectRuntime()} />
        }
      >
        <If when={Boolean(inspectError())}>
          <View class="rounded-md bg-destructive/12 px-3 py-2">
            <Text class="text-sm text-destructive">{inspectError()}</Text>
          </View>
        </If>

        <If when={runtimeSnapshot() !== null}>
          <View testID="effective-runtime-snapshot" class="gap-4">
            <SettingsGroupCard class="p-3.5 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-tertiary">{t("settings.runtime.engine")}</Text>
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-base font-mono font-medium text-foreground">{runtimeSnapshot()!.engine}</Text>
                  <ToneBadge label={runtimeSnapshot()!.protocol} tone="neutral" />
                </View>
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-tertiary">{t("settings.runtime.sandbox")}</Text>
                <Text class="text-base font-mono text-foreground">{runtimeSnapshot()!.sandboxBackend}</Text>
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-tertiary">{t("settings.permissions.modeLabel")}</Text>
                <ToneBadge
                  label={runtimeSnapshot()!.planMode ? "plan" : runtimeSnapshot()!.permissionMode}
                  tone={runtimeSnapshot()!.permissionMode === "auto" ? "warning" : "accent"}
                />
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-tertiary">{t("settings.runtime.memoryHub")}</Text>
                <ToneBadge
                  label={memoryHubStateLabel(runtimeSnapshot()!.memoryHub.state)}
                  tone={runtimeSnapshot()!.memoryHub.state === "active" ? "success" : "neutral"}
                />
              </View>
            </SettingsGroupCard>

            <View class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm font-medium text-ink-secondary">{t("settings.runtime.mountedMcp")}</Text>
                <Text class="text-sm text-ink-tertiary tabular-nums">
                  {t("settings.runtime.mcpToolsCount", { count: runtimeSnapshot()!.totalMcpTools })}
                </Text>
              </View>
              <SettingsGroupCard class="p-3 gap-1.5">
                <If when={runtimeSnapshot()!.mcpServers.length > 0} else={<Text class="text-sm text-ink-tertiary">{t("settings.mcp.empty")}</Text>}>
                  <Each of={runtimeSnapshot()!.mcpServers} key={(m) => `${m.source}:${m.name}`}>
                    {(srv) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-base font-mono text-foreground truncate">{srv().name}</Text>
                        <ToneBadge label={srv().transport} tone="neutral" />
                      </View>
                    )}
                  </Each>
                </If>
              </SettingsGroupCard>
            </View>

            <SettingsGroupCard class="p-3 gap-1.5">
              <Each of={Object.entries(runtimeSnapshot()!.effectScopes ?? {})} key={([k]) => k}>
                {(pair) => (
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-sm font-mono text-foreground">{pair()[0]}</Text>
                    <ToneBadge label={formatEffectScopeLabel(pair()[1])} tone={effectScopeTone(pair()[1])} />
                  </View>
                )}
              </Each>
            </SettingsGroupCard>
          </View>
        </If>
      </ToneSheet>

      {/* Delete Custom Engine Confirmation */}
      <ToneDialog
        open={Boolean(deleteAcpTarget())}
        role="alertdialog"
        title={t("settings.harness.removeCustomAcp")}
        description={deleteAcpTarget()?.displayName ?? ""}
        onClose={() => deleteAcpTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => deleteAcpTarget.set(null)} />
            <ToneButton variant="danger" label={t("common.remove")} onPress={() => void handleDeleteAcpConfirmed()} />
          </>
        }
      />
    </View>
  );
}
