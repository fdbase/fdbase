/**
 * HarnessSettingsPane — Local CLI Agent Harness diagnostics, L1/L2 engine cards (ZeroClaw pinned),
 * custom ACP CRUD, Own-Memory isolation policy, Trusted Network Proxy/CA, and embedded
 * Effective Runtime Inspector drawer (ZC-23, ZC-30, ZC-32).
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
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
  NetworkProxyStateResponse,
  OwnMemoryDescriptor,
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
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSheet,
  ToneSwitch,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";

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
    if (existing) {
      existing.tier = builtin ? "L1" : reg.tier;
      existing.isCustomAcp = !builtin && reg.tier !== "L1";
      if (!existing.version && reg.version) existing.version = reg.version;
      continue;
    }
    byId.set(reg.id, {
      id: reg.id,
      displayName: reg.name || reg.id,
      tier: builtin ? "L1" : reg.tier,
      isBuiltin: builtin,
      isCustomAcp: !builtin && reg.tier !== "L1",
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

function authKindLabel(kind: CliAuthKind): string {
  if (kind === "builtin") return t("settings.harness.auth.builtin");
  if (kind === "byok_api_key") return t("settings.harness.auth.byok_api_key");
  if (kind === "oauth_or_session") return t("settings.harness.auth.oauth_or_session");
  return t("settings.harness.auth.not_configured");
}

function memoryHubStateLabel(state: EffectiveRuntimeSnapshot["memoryHub"]["state"]): string {
  if (state === "active") return t("settings.runtime.memoryHub.active");
  if (state === "degraded_noop") return t("settings.runtime.memoryHub.degraded_noop");
  if (state === "disabled") return t("settings.runtime.memoryHub.disabled");
  return t("settings.runtime.memoryHub.unbound");
}

function CommandSnippetRow(props: { label: string; command: string; testID: string }): JSX.Element {
  return (
    <View class="rounded-sm bg-code-bg px-3 py-2 flex-row items-center justify-between gap-2">
      <View class="flex-1 min-w-0 gap-0.5">
        <Text class="text-xs text-ink-tertiary">{props.label}</Text>
        <Text class="text-xs font-mono text-foreground truncate">{props.command}</Text>
      </View>
      <ToneCopyButton
        text={() => props.command}
        label={t("agent.code.copy")}
        copiedLabel={t("agent.code.copied")}
        testID={props.testID}
      />
    </View>
  );
}

export function HarnessSettingsPane(props?: { readOnly?: boolean }): JSX.Element {
  const diagnostics = signal<CliAgentDiagnostic[]>([]);
  const ownMemoryDescriptors = signal<OwnMemoryDescriptor[]>([]);
  const registry = signal<HarnessAgentInfo[]>([]);
  const scanning = signal(false);
  const probingId = signal<string | null>(null);
  const ownMemoryMode = signal<OwnMemoryMode>("fdbase_managed");

  // Custom ACP form state
  const acpFormOpen = signal(false);
  const editingAcpId = signal<string | null>(null);
  const acpId = signal("");
  const acpName = signal("");
  const acpCommand = signal("");
  const acpArgs = signal("");
  const acpFormError = signal<string | null>(null);
  const savingAcp = signal(false);
  const deleteAcpTarget = signal<HarnessCardModel | null>(null);

  // Effective Runtime Inspector drawer state (ZC-32)
  const inspectorOpen = signal(false);
  const inspectEngine = signal("zeroclaw");
  const inspectCwd = signal(".");
  const inspecting = signal(false);
  const runtimeSnapshot = signal<EffectiveRuntimeSnapshot | null>(null);
  const inspectError = signal<string | null>(null);

  // Trusted Network Proxy & Custom CA state (ZC-23)
  const proxyState = signal<NetworkProxyStateResponse>({
    config: { enabled: false },
    configEpoch: 1,
    effectScope: "reconnect_required",
  });
  const proxyEnabled = signal(false);
  const httpProxy = signal("");
  const httpsProxy = signal("");
  const noProxy = signal("");
  const customCaPath = signal("");
  const savingProxy = signal(false);

  const policyLocked = computed(() => isLocalCliPolicyLocked(activeServer()));
  const effectiveReadOnly = computed(() => Boolean(props?.readOnly || policyLocked()));
  const cards = computed(() => sortHarnessEntries(diagnostics(), registry()));
  const l1Cards = computed(() => cards().filter((c) => c.tier === "L1"));
  const l2Cards = computed(() => cards().filter((c) => c.tier !== "L1"));

  const loadAll = async (forceRefresh = false) => {
    scanning.set(true);
    try {
      const [diagRes, regList, proxyRes, prefs] = await Promise.all([
        nativeBridge.harnessDiagnostics(forceRefresh).catch(() => ({ updatedAt: "", diagnostics: [], ownMemoryDescriptors: [] })),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
        nativeBridge.networkProxyGet().catch(() => proxyState()),
        nativeBridge.appStateGet().catch(() => null),
      ]);
      diagnostics.set(diagRes.diagnostics ?? []);
      ownMemoryDescriptors.set(diagRes.ownMemoryDescriptors ?? []);
      registry.set(regList);
      proxyState.set(proxyRes);
      proxyEnabled.set(Boolean(proxyRes.config.enabled));
      httpProxy.set(proxyRes.config.httpProxy ?? "");
      httpsProxy.set(proxyRes.config.httpsProxy ?? "");
      noProxy.set(proxyRes.config.noProxy ?? "");
      customCaPath.set(proxyRes.config.customCaPath ?? "");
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

  const handlePickCaFile = async () => {
    if (effectiveReadOnly()) return;
    try {
      const picked = await FileDialog.openFile();
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (typeof path === "string" && path) customCaPath.set(path);
    } catch {
      // cancelled or headless
    }
  };

  const handleSaveProxy = async () => {
    if (effectiveReadOnly()) return;
    savingProxy.set(true);
    try {
      const updated = await nativeBridge.networkProxySet({
        enabled: proxyEnabled(),
        httpProxy: httpProxy().trim() || null,
        httpsProxy: httpsProxy().trim() || null,
        noProxy: noProxy().trim() || null,
        customCaPath: customCaPath().trim() || null,
      });
      proxyState.set(updated);
      pushToast({ title: t("settings.network.savedToast"), description: t("settings.network.reconnectNotice"), severity: "success" });
    } catch (e) {
      pushToast({ title: t("settings.network.saveFailed"), description: e instanceof Error ? e.message : String(e), severity: "danger" });
    } finally {
      savingProxy.set(false);
    }
  };

  const ownMemoryOptions = (): readonly ToneSegmentedItem<OwnMemoryMode>[] => [
    { value: "fdbase_managed", label: t("settings.harness.ownMemory.fdbase_managed") },
    { value: "harness_own", label: t("settings.harness.ownMemory.harness_own") },
    { value: "both_warned", label: t("settings.harness.ownMemory.both_warned") },
  ];

  const renderEngineCard = (card: () => HarnessCardModel, isLast: () => boolean) => {
    const status = () => healthStatusBadge(card().healthStatus);
    const remediation = () => {
      const c = card();
      if (c.remediationCommand) return c.remediationCommand;
      if (c.healthStatus === "not_installed" && c.installCmd) return c.installCmd;
      return c.isOutdated && c.upgradeCmd ? c.upgradeCmd : null;
    };

    return (
      <View testID={`harness-card-${card().id}`} class={`px-4 py-3.5 gap-2.5 ${isLast() ? "" : "border-b border-border"}`}>
        <View class="flex-row items-start justify-between gap-3">
          <View class="flex-1 min-w-0 flex-row items-start gap-3">
            <View class="w-7 h-7 rounded-sm bg-tint-field items-center justify-center shrink-0 mt-0.5">
              <EngineIcon engineId={card().id} size={16} />
            </View>
            <View class="flex-1 min-w-0 gap-1">
              <View class="flex-row items-center gap-1.5 flex-wrap">
                <Text class="text-sm font-semibold text-foreground">{card().displayName}</Text>
                <ToneBadge label={card().tier} tone={card().isBuiltin ? "accent" : "neutral"} />
                <ToneBadge label={status().label} tone={status().tone} />
                <ToneBadge label={authKindLabel(card().authKind)} tone="neutral" />
                <If when={card().byokOnlyCompliance}>
                  <ToneBadge label={t("settings.harness.byokCompliance")} tone="accent" />
                </If>
              </View>
              <View class="flex-row items-center gap-3 flex-wrap">
                <Text class="text-xs font-mono text-ink-tertiary">{card().binary}</Text>
                <If when={Boolean(card().parsedSemver || card().version)}>
                  <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                    {`${t("settings.harness.versionLabel")}: ${card().parsedSemver ?? card().version}`}
                  </Text>
                </If>
                <If when={Boolean(card().minSupportedVersion)}>
                  <Text class={`text-xs font-mono tabular-nums ${card().isOutdated ? "text-attention" : "text-ink-tertiary"}`}>
                    {`${t("settings.harness.minVersionLabel")}: >= ${card().minSupportedVersion}`}
                  </Text>
                </If>
              </View>
              <If when={Boolean(card().resolvedPath)}>
                <Text class="text-xs font-mono text-ink-tertiary truncate">
                  {`${t("settings.harness.resolvedPathLabel")}: ${card().resolvedPath}`}
                </Text>
              </If>
              <If when={Boolean(card().diagnosticSummary)}>
                <Text class="text-xs text-ink-secondary">{card().diagnosticSummary}</Text>
              </If>
              <If when={card().oauthDetectedButBlocked}>
                <View class="rounded-sm bg-warning/12 px-2.5 py-1.5 flex-row items-center gap-2">
                  <ToneIcon name="alert-circle" size={14} class="tint-attention shrink-0" />
                  <Text class="text-xs text-attention flex-1">{t("settings.harness.oauthBlockedWarning")}</Text>
                </View>
              </If>
            </View>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <ToneButton variant="ghost" size="sm" label={t("settings.runtime.inspect")} testID={`harness-inspect-${card().id}`} onPress={() => void runInspectRuntime(card().id)} />
            <If when={card().isCustomAcp}>
              <ToneButton variant="ghost" size="sm" label={t("settings.compute.probe")} busy={probingId() === card().id} testID={`harness-probe-acp-${card().id}`} onPress={() => void handleProbeEngine(card().id)} />
              <If when={!effectiveReadOnly()}>
                <ToneButton variant="ghost" size="sm" label={t("common.edit")} testID={`harness-edit-acp-${card().id}`} onPress={() => openAcpForm(card())} />
                <ToneButton variant="ghost" size="sm" label={t("settings.harness.removeCustomAcp")} testID={`harness-remove-acp-${card().id}`} onPress={() => deleteAcpTarget.set(card())} />
              </If>
            </If>
          </View>
        </View>

        <If when={Boolean(remediation())}>
          <CommandSnippetRow label={t("settings.harness.remediationTitle")} command={remediation()!} testID={`harness-copy-fix-${card().id}`} />
        </If>
        <If when={Boolean(card().byokEnvHint && (card().healthStatus === "auth_missing" || card().oauthDetectedButBlocked))}>
          <CommandSnippetRow label={t("settings.harness.byokHint")} command={card().byokEnvHint!} testID={`harness-copy-byok-${card().id}`} />
        </If>
      </View>
    );
  };

  return (
    <View testID="harness-settings-pane" class="gap-5">
      {/* Header */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2">
          <Text class="text-2xl font-semibold text-foreground">{t("settings.harness.title")}</Text>
          <ToneBadge label={t("settings.scope.localMachineBadge")} tone="neutral" />
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <ToneButton variant="secondary" size="sm" label={t("settings.runtime.inspect")} testID="harness-inspect-runtime-btn" onPress={() => void runInspectRuntime()} />
          <ToneButton variant="secondary" size="sm" label={t("settings.harness.rescan")} busy={scanning()} testID="harness-rescan-btn" onPress={() => void loadAll(true)} />
          <If when={!effectiveReadOnly()}>
            <ToneButton variant="primary" size="sm" label={t("settings.harness.addCustomAcp")} testID="harness-add-acp-btn" onPress={() => openAcpForm()} />
          </If>
        </View>
      </View>

      {/* Enterprise Policy Lock Banner */}
      <If when={policyLocked()}>
        <View testID="harness-policy-lock-banner" style={G2} class="rounded-lg bg-warning/12 px-4 py-3 flex-row items-center gap-2.5">
          <ToneIcon name="lock" size={15} class="tint-attention shrink-0" />
          <View class="flex-1 gap-0.5">
            <Text class="text-sm font-medium text-attention">{t("settings.scope.edgePolicyLocked")}</Text>
            <Text class="text-xs text-ink-secondary">
              {`${activeServer()?.name ?? ""}: allowLocalCli=${String(activeServer()?.allowLocalCli !== false)}, allowLocalLlm=${String(activeServer()?.allowLocalLlm !== false)}`}
            </Text>
          </View>
        </View>
      </If>

      {/* Custom ACP Create/Edit Form */}
      <If when={acpFormOpen()}>
        <View testID="harness-acp-form" style={G2} class="rounded-xl bg-surface p-4 gap-3">
          <Text class="text-sm font-semibold text-foreground">
            {editingAcpId() ? t("common.edit") : t("settings.harness.addCustomAcp")}
          </Text>
          <View class="flex-row gap-2">
            <ToneInput label="ID" value={acpId()} readonly={Boolean(editingAcpId())} placeholder="my-acp-agent" testID="harness-acp-id-input" class="flex-1" onChange={(v) => acpId.set(v)} />
            <ToneInput label={t("settings.compute.sshLabel")} value={acpName()} placeholder="My ACP Agent" testID="harness-acp-name-input" class="flex-1" onChange={(v) => acpName.set(v)} />
          </View>
          <View class="flex-row gap-2">
            <ToneInput label={t("settings.mcp.commandLabel")} value={acpCommand()} placeholder="npx" testID="harness-acp-cmd-input" class="flex-1" onChange={(v) => acpCommand.set(v)} />
            <ToneInput label={t("settings.mcp.argsLabel")} value={acpArgs()} placeholder="-y @org/agent-acp" testID="harness-acp-args-input" class="flex-1" onChange={(v) => acpArgs.set(v)} />
          </View>
          <If when={Boolean(acpFormError())}>
            <Text class="text-xs text-destructive">{acpFormError()}</Text>
          </If>
          <View class="flex-row items-center justify-end gap-2">
            <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={() => acpFormOpen.set(false)} />
            <ToneButton variant="primary" size="sm" label={t("common.save")} busy={savingAcp()} testID="harness-acp-save-btn" onPress={() => void handleSaveAcp()} />
          </View>
        </View>
      </If>

      {/* L1 Engines Card Group (ZeroClaw pinned + claude/codex/pi) */}
      <If when={l1Cards().length > 0} else={<ToneEmpty title={t("settings.harness.empty")} />}>
        <View style={G2} class="rounded-xl bg-surface overflow-hidden">
          <Each of={l1Cards()} key={(c) => c.id}>
            {(card, idx) => renderEngineCard(card, () => idx() === l1Cards().length - 1)}
          </Each>
        </View>
      </If>

      {/* L2 Custom ACP Engines */}
      <View class="gap-2">
        <Text class="text-xs font-medium text-ink-tertiary px-1">{t("settings.harness.customAcpTitle")}</Text>
        <If
          when={l2Cards().length > 0}
          else={
            <View style={G2} class="rounded-xl bg-surface px-4 py-4">
              <Text class="text-xs text-ink-tertiary">{t("settings.harness.empty")}</Text>
            </View>
          }
        >
          <View style={G2} class="rounded-xl bg-surface overflow-hidden">
            <Each of={l2Cards()} key={(c) => c.id}>
              {(card, idx) => renderEngineCard(card, () => idx() === l2Cards().length - 1)}
            </Each>
          </View>
        </If>
      </View>

      {/* Own Memory Isolation Policy */}
      <View style={G2} class="rounded-xl bg-surface p-4 gap-3">
        <Text class="text-sm font-semibold text-foreground">{t("settings.harness.ownMemoryTitle")}</Text>
        <ToneSegmented items={ownMemoryOptions()} value={ownMemoryMode} size="sm" testID="harness-own-memory-segmented" onChange={(mode) => void handleOwnMemoryChange(mode)} />
        <If when={ownMemoryDescriptors().length > 0}>
          <View class="gap-2 pt-1">
            <Each of={ownMemoryDescriptors()} key={(d) => d.harnessId}>
              {(desc) => (
                <View class="rounded-sm bg-tint-group px-3 py-2 gap-0.5">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-xs font-mono font-medium text-foreground">{desc().harnessId}</Text>
                    <ToneBadge label={desc().switch} tone="neutral" />
                  </View>
                  <If when={desc().sharedRisk}>
                    <Text class="text-xs text-attention">{desc().riskNote || t("settings.harness.sharedRiskWarning")}</Text>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* Trusted Network Proxy & Custom CA (ZC-23 / ZC-32) */}
      <View testID="harness-network-proxy-card" style={G2} class="rounded-xl bg-surface overflow-hidden">
        <View class="px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2 flex-wrap">
            <Text class="text-sm font-semibold text-foreground">{t("settings.network.title")}</Text>
            <ToneBadge label={t("settings.runtime.configEpoch", { epoch: proxyState().configEpoch })} tone="neutral" />
            <ToneBadge label={formatEffectScopeLabel(proxyState().effectScope)} tone={effectScopeTone(proxyState().effectScope)} />
          </View>
          <ToneSwitch checked={proxyEnabled()} disabled={effectiveReadOnly()} accessibilityLabel={t("settings.network.enableProxy")} testID="harness-proxy-enabled-switch" onChange={(c) => proxyEnabled.set(c)} />
        </View>
        <View class="p-4 gap-3">
          <View class="flex-row gap-2">
            <ToneInput label={t("settings.network.httpProxyLabel")} value={httpProxy()} readonly={effectiveReadOnly()} placeholder="http://127.0.0.1:7890" testID="harness-http-proxy-input" class="flex-1" onChange={(v) => httpProxy.set(v)} />
            <ToneInput label={t("settings.network.httpsProxyLabel")} value={httpsProxy()} readonly={effectiveReadOnly()} placeholder="http://127.0.0.1:7890" testID="harness-https-proxy-input" class="flex-1" onChange={(v) => httpsProxy.set(v)} />
          </View>
          <ToneInput label={t("settings.network.noProxyLabel")} value={noProxy()} readonly={effectiveReadOnly()} placeholder={t("settings.network.noProxyPlaceholder")} testID="harness-no-proxy-input" onChange={(v) => noProxy.set(v)} />
          <View class="flex-row items-end gap-2">
            <ToneInput label={t("settings.network.customCaLabel")} value={customCaPath()} readonly={effectiveReadOnly()} placeholder={t("settings.network.customCaPlaceholder")} testID="harness-custom-ca-input" class="flex-1" onChange={(v) => customCaPath.set(v)} />
            <If when={!effectiveReadOnly()}>
              <ToneButton variant="secondary" size="sm" label={t("settings.network.chooseCaFile")} onPress={() => void handlePickCaFile()} />
            </If>
          </View>
          <View class="flex-row items-center justify-between gap-2 pt-1">
            <Text class="text-xs text-ink-tertiary flex-1">{t("settings.network.reconnectNotice")}</Text>
            <If when={!effectiveReadOnly()}>
              <ToneButton variant="primary" size="sm" label={t("settings.network.save")} busy={savingProxy()} testID="harness-proxy-save-btn" onPress={() => void handleSaveProxy()} />
            </If>
          </View>
        </View>
      </View>

      {/* Effective Runtime Inspector Drawer (ZC-32) */}
      <ToneSheet
        open={inspectorOpen()}
        title={t("settings.runtime.title")}
        subtitle={`${inspectEngine()} · ${inspectCwd()}`}
        widthClass="w-[540px]"
        onClose={() => inspectorOpen.set(false)}
        headerActions={
          <ToneButton variant="ghost" size="sm" label={t("common.refresh")} busy={inspecting()} testID="runtime-inspector-refresh-btn" onPress={() => void runInspectRuntime()} />
        }
      >
        <If when={Boolean(inspectError())}>
          <View class="rounded-md bg-destructive/12 px-3 py-2">
            <Text class="text-xs text-destructive">{inspectError()}</Text>
          </View>
        </If>

        <If when={runtimeSnapshot() !== null}>
          <View testID="effective-runtime-snapshot" class="gap-4">
            <View style={G2} class="rounded-lg bg-surface p-3.5 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-ink-tertiary">{t("settings.runtime.engine")}</Text>
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-xs font-mono font-medium text-foreground">{runtimeSnapshot()!.engine}</Text>
                  <ToneBadge label={runtimeSnapshot()!.protocol} tone="neutral" />
                  <ToneBadge label={t("settings.runtime.configEpoch", { epoch: runtimeSnapshot()!.configEpoch })} tone="accent" />
                </View>
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-ink-tertiary">{t("settings.runtime.sandbox")}</Text>
                <Text class="text-xs font-mono text-foreground">{runtimeSnapshot()!.sandboxBackend}</Text>
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-ink-tertiary">{t("settings.permissions.modeLabel")}</Text>
                <ToneBadge
                  label={runtimeSnapshot()!.planMode ? "plan" : runtimeSnapshot()!.permissionMode}
                  tone={runtimeSnapshot()!.permissionMode === "auto" ? "warning" : "accent"}
                />
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-ink-tertiary">{t("settings.runtime.memoryHub")}</Text>
                <ToneBadge
                  label={memoryHubStateLabel(runtimeSnapshot()!.memoryHub.state)}
                  tone={runtimeSnapshot()!.memoryHub.state === "active" ? "success" : "neutral"}
                />
              </View>
              <If when={runtimeSnapshot()!.trustedProxyActive}>
                <ToneBadge label={t("settings.runtime.proxyActive")} tone="accent" />
              </If>
            </View>

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">{t("settings.runtime.allowedRoots")}</Text>
              <View style={G2} class="rounded-lg bg-surface p-3 gap-1">
                <Each of={runtimeSnapshot()!.allowedRoots} key={(r) => r}>
                  {(root) => <Text class="text-xs font-mono text-foreground truncate">{root()}</Text>}
                </Each>
              </View>
            </View>

            <View class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-medium text-ink-secondary">{t("settings.runtime.mountedMcp")}</Text>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {t("settings.runtime.mcpToolsCount", { count: runtimeSnapshot()!.totalMcpTools })}
                </Text>
              </View>
              <View style={G2} class="rounded-lg bg-surface p-3 gap-1.5">
                <If when={runtimeSnapshot()!.mcpServers.length > 0} else={<Text class="text-xs text-ink-tertiary">{t("settings.mcp.empty")}</Text>}>
                  <Each of={runtimeSnapshot()!.mcpServers} key={(m) => `${m.source}:${m.name}`}>
                    {(srv) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs font-mono text-foreground truncate">{srv().name}</Text>
                        <View class="flex-row items-center gap-1.5 shrink-0">
                          <ToneBadge label={srv().transport} tone="neutral" />
                          <If when={srv().toolCount !== null && srv().toolCount !== undefined}>
                            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">{`${srv().toolCount}`}</Text>
                          </If>
                        </View>
                      </View>
                    )}
                  </Each>
                </If>
              </View>
            </View>

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">{t("settings.runtime.appliedEnv")}</Text>
              <View style={G2} class="rounded-lg bg-surface p-3 gap-1.5">
                <If when={runtimeSnapshot()!.appliedEnv.length > 0} else={<Text class="text-xs text-ink-tertiary">—</Text>}>
                  <Each of={runtimeSnapshot()!.appliedEnv} key={(e) => e.key}>
                    {(entry) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs font-mono text-foreground">{entry().key}</Text>
                        <Text class="text-xs font-mono text-ink-secondary truncate">{entry().valuePreview}</Text>
                      </View>
                    )}
                  </Each>
                </If>
              </View>
            </View>

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">{t("settings.runtime.blockedEnv")}</Text>
              <View style={G2} class="rounded-lg bg-surface p-3 gap-1.5">
                <If when={runtimeSnapshot()!.blockedEnv.length > 0} else={<Text class="text-xs text-ink-tertiary">—</Text>}>
                  <Each of={runtimeSnapshot()!.blockedEnv} key={(e) => e.key}>
                    {(entry) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs font-mono text-destructive">{entry().key}</Text>
                        <Text class="text-xs text-ink-secondary truncate">{entry().reason}</Text>
                      </View>
                    )}
                  </Each>
                </If>
              </View>
            </View>

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">
                {`${t("settings.runtime.scope.immediate")} / ${t("settings.runtime.scope.next_turn")} / ${t("settings.runtime.scope.reconnect_required")}`}
              </Text>
              <View style={G2} class="rounded-lg bg-surface p-3 gap-1.5">
                <Each of={Object.entries(runtimeSnapshot()!.effectScopes ?? {})} key={([k]) => k}>
                  {(pair) => (
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs font-mono text-foreground">{pair()[0]}</Text>
                      <ToneBadge label={formatEffectScopeLabel(pair()[1])} tone={effectScopeTone(pair()[1])} />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </View>
        </If>
      </ToneSheet>

      {/* Delete Custom ACP Confirmation */}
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
