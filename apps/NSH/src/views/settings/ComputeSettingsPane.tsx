/**
 * ComputeSettingsPane — Clean Codync grouped rows for Compute Node & SSH remote nodes.
 */
import { type JSX, signal, Text, View } from "nsh";
import { type MessageKey, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServer, activeServerId, pushToast } from "../../lib/store";
import type { ComputeNodeStatus, SshNodeInfo } from "../../lib/types";
import { ToneBadge, ToneButton, ToneEmpty, ToneInput, ToneSwitch } from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import { st } from "./settingsI18n";

const ALL_CAPABILITIES: { id: string; labelKey?: MessageKey; literal?: string }[] = [
  { id: "local_cli", labelKey: "settings.compute.cap.local_cli" },
  { id: "local_llm", labelKey: "settings.compute.cap.local_llm" },
  { id: "audio_transcribe", labelKey: "settings.compute.cap.audio_transcribe" },
  { id: "worktree_exec", literal: "Worktree" },
];

function extractSelectedCaps(ns: ComputeNodeStatus): string[] {
  const result = new Set<string>();
  for (const cap of ns.capabilities ?? []) {
    if (cap === "localCliAgents" || cap === "local_cli") result.add("local_cli");
    else if (cap === "localModelBridge" || cap === "local_llm") result.add("local_llm");
    else if (cap === "localFiles" || cap === "local_files" || cap === "worktree_exec") {
      result.add("worktree_exec");
    } else {
      result.add(cap);
    }
  }
  if (ns.localCapabilities) {
    if (ns.localCapabilities.localCliAgents) result.add("local_cli");
    if (ns.localCapabilities.localModelBridge) result.add("local_llm");
    if (ns.localCapabilities.localFiles) result.add("worktree_exec");
  }
  return Array.from(result);
}

export function ComputeSettingsPane(): JSX.Element {
  const status = signal<ComputeNodeStatus>({
    bound: false,
    enabled: false,
    connected: false,
    capabilities: [],
    activeJobs: 0,
  });
  const selectedCaps = signal<string[]>(["local_cli", "worktree_exec"]);
  const nodeName = signal("mac-workstation");
  const nodeToken = signal("");
  const nodeTokenError = signal<string | null>(null);
  const binding = signal(false);
  const unbinding = signal(false);
  const sshNodes = signal<SshNodeInfo[]>([]);
  const probingId = signal<string | null>(null);

  // Add / Edit SSH Host form signals (#7538 per-field)
  const sshFormOpen = signal(false);
  const editingSshId = signal<string | null>(null);
  const sshLabel = signal("");
  const sshHost = signal("");
  const sshPort = signal("22");
  const sshUser = signal("root");
  const savingSsh = signal(false);
  const policyBlocksCompute = () => activeServer()?.allowComputeNode === false;

  const loadData = async () => {
    const [ns, ssh] = await Promise.all([
      nativeBridge.nodeStatus(activeServerId()).catch(() => status()),
      nativeBridge.sshList().catch(() => [] as SshNodeInfo[]),
    ]);
    status.set(ns);
    const derivedCaps = extractSelectedCaps(ns);
    if (derivedCaps.length > 0) selectedCaps.set(derivedCaps);
    if (ns.nodeSlug) nodeName.set(ns.nodeSlug);
    sshNodes.set(ssh);
  };

  void loadData();

  const toggleCap = async (capId: string) => {
    const prev = selectedCaps();
    const next = prev.includes(capId) ? prev.filter((c) => c !== capId) : [...prev, capId];
    selectedCaps.set(next);
    try {
      const updated = await nativeBridge.nodeSetCapabilities({
        serverId: activeServerId(),
        capabilities: next,
        localCapabilities: {
          localCliAgents: next.includes("local_cli"),
          localModelBridge: next.includes("local_llm"),
          localFiles: next.includes("worktree_exec"),
        },
      });
      status.set(updated);
      const synced = extractSelectedCaps(updated);
      if (synced.length > 0) selectedCaps.set(synced);
    } catch (err) {
      selectedCaps.set(prev);
      pushToast({
        title: t("settings.compute.toggleFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleToggleEnabled = async (next: boolean) => {
    if (policyBlocksCompute()) return;
    try {
      const updated = await nativeBridge.nodeSetEnabled(next, activeServerId());
      status.set(updated);
    } catch (err) {
      pushToast({
        title: t("settings.compute.toggleFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleBind = async () => {
    if (policyBlocksCompute()) return;
    const cleanName = nodeName().trim();
    const cleanToken = nodeToken().trim();
    if (!cleanName) return;
    if (!cleanToken) {
      nodeTokenError.set(t("settings.compute.nodeTokenRequired"));
      return;
    }
    nodeTokenError.set(null);
    binding.set(true);
    try {
      const caps = selectedCaps();
      const updated = await nativeBridge.nodeBind({
        serverId: activeServerId(),
        nodeName: cleanName,
        slug: cleanName,
        nodeToken: cleanToken,
        capabilities: caps,
        localCapabilities: {
          localCliAgents: caps.includes("local_cli"),
          localModelBridge: caps.includes("local_llm"),
          localFiles: caps.includes("worktree_exec"),
        },
      });
      status.set(updated);
      nodeToken.set("");
    } catch (err) {
      pushToast({
        title: t("settings.compute.bindFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      binding.set(false);
    }
  };

  const handleUnbind = async () => {
    unbinding.set(true);
    try {
      const updated = await nativeBridge.nodeSetEnabled(false, activeServerId());
      status.set(updated);
    } catch (err) {
      pushToast({
        title: t("settings.compute.unbindFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      unbinding.set(false);
    }
  };

  const openAddSshForm = () => {
    editingSshId.set(null);
    sshLabel.set("");
    sshHost.set("");
    sshPort.set("22");
    sshUser.set("root");
    animateAgentLayout(160);
    sshFormOpen.set(true);
  };

  const openEditSshForm = (node: SshNodeInfo) => {
    editingSshId.set(node.id);
    sshLabel.set(node.label || node.name);
    sshHost.set(node.host);
    sshPort.set(String(node.port || 22));
    sshUser.set(node.user ?? "");
    animateAgentLayout(160);
    sshFormOpen.set(true);
  };

  const handleSaveSsh = async () => {
    const label = sshLabel().trim();
    const host = sshHost().trim();
    if (!host) return;
    const parsedPort = Number(sshPort().trim());
    const port = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 22;
    savingSsh.set(true);
    try {
      const saved = await nativeBridge.sshUpsert({
        id: editingSshId() ?? undefined,
        label: label || host,
        name: label || host,
        host,
        port,
        user: sshUser().trim() || undefined,
      });
      animateAgentLayout(160);
      sshNodes.update((list) => {
        const exists = list.some((n) => n.id === saved.id);
        return exists ? list.map((n) => (n.id === saved.id ? saved : n)) : [...list, saved];
      });
      editingSshId.set(null);
      sshFormOpen.set(false);
    } catch (err) {
      pushToast({
        title: t("settings.compute.sshSaveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingSsh.set(false);
    }
  };

  const handleDeleteSsh = async (id: string) => {
    try {
      await nativeBridge.sshDelete(id);
      animateAgentLayout(160);
      sshNodes.update((list) => list.filter((n) => n.id !== id));
    } catch (err) {
      pushToast({
        title: t("settings.compute.sshSaveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleProbeSsh = async (id: string) => {
    probingId.set(id);
    try {
      const probed = await nativeBridge.sshProbe(id);
      sshNodes.update((list) =>
        list.map((n) => {
          if (n.id !== id) return n;
          return {
            ...n,
            ...probed,
            id: probed.id || n.id,
            label: probed.label || n.label || probed.name || n.name,
            name: probed.name || n.name || probed.label || n.label,
            host: probed.host || n.host,
            port: probed.port || n.port,
            user: probed.user ?? n.user,
          };
        }),
      );
    } catch (err) {
      pushToast({
        title: t("settings.compute.sshProbeFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      probingId.set(null);
    }
  };

  return (
    <View class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.compute.title")}</Text>

      <If when={policyBlocksCompute()}>
        <View
          style={G2}
          testID="compute-policy-lock-banner"
          class="rounded-[12px] bg-tint-group border border-border px-4 py-3 gap-1"
        >
          <View class="flex-row items-center gap-2">
            <ToneBadge label={st("scope.policyLockedTitle")} tone="warning" />
            <Text class="text-xs font-medium text-foreground">
              {activeServer()?.name ?? ""}
            </Text>
          </View>
          <Text class="text-xs text-ink-secondary">{st("scope.policyLockedCompute")}</Text>
        </View>
      </If>

      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2 flex-wrap">
            <Text class="text-sm font-medium text-foreground">{t("settings.compute.enableLocal")}</Text>
            <ToneBadge
              label={
                status().connected
                  ? t("settings.compute.status.online")
                  : status().bound
                    ? t("settings.compute.status.bound")
                    : t("settings.compute.status.unbound")
              }
              tone={status().connected ? "success" : "neutral"}
            />
            <If when={status().bound || status().activeJobs > 0}>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {t("settings.compute.activeJobs", { count: status().activeJobs })}
              </Text>
            </If>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <If when={status().bound && status().enabled}>
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("settings.compute.unbind")}
                busy={unbinding()}
                testID="compute-node-unbind-btn"
                onPress={() => void handleUnbind()}
              />
            </If>
            <ToneSwitch
              checked={status().enabled}
              disabled={policyBlocksCompute()}
              accessibilityLabel={t("settings.compute.enableLocal")}
              onChange={(checked) => void handleToggleEnabled(checked)}
            />
          </View>
        </View>

        <View class="px-4 py-3 border-b border-border gap-2">
          <Text class="text-xs text-ink-tertiary">{t("settings.compute.capabilities")}</Text>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={ALL_CAPABILITIES} key={(c) => c.id}>
              {(cap) => (
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={cap().labelKey ? t(cap().labelKey!) : (cap().literal ?? cap().id)}
                  selected={selectedCaps().includes(cap().id)}
                  disabled={policyBlocksCompute()}
                  testID={`compute-cap-${cap().id}`}
                  onPress={() => void toggleCap(cap().id)}
                />
              )}
            </Each>
          </View>
        </View>

        <View class="px-4 py-3 gap-2.5">
          <View class="flex-row items-start gap-2">
            <ToneInput
              label={t("settings.compute.nodeName")}
              value={nodeName()}
              placeholder="mac-workstation"
              testID="compute-node-name-input"
              class="flex-1"
              onChange={(v) => nodeName.set(v)}
            />
            <ToneInput
              label={t("settings.compute.nodeToken")}
              value={nodeToken()}
              masked={true}
              placeholder={t("settings.compute.nodeTokenPlaceholder")}
              error={nodeTokenError()}
              testID="compute-node-token-input"
              class="flex-1"
              onChange={(v) => {
                nodeToken.set(v);
                if (nodeTokenError()) nodeTokenError.set(null);
              }}
              onSubmit={() => void handleBind()}
            />
          </View>
          <View class="flex-row justify-end">
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.compute.bind")}
              busy={binding()}
              disabled={policyBlocksCompute()}
              testID="compute-node-bind-btn"
              onPress={() => void handleBind()}
            />
          </View>
        </View>
      </View>

      <View class="gap-2">
        <View class="flex-row items-center justify-between px-1">
          <Text class="text-xs text-ink-tertiary">{t("settings.compute.sshHosts")}</Text>
          <View class="flex-row items-center gap-1.5">
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("common.refresh")}
              onPress={() => void loadData()}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={sshFormOpen() ? t("common.cancel") : t("settings.compute.addSsh")}
              testID="ssh-add-btn"
              onPress={() => {
                if (sshFormOpen()) {
                  sshFormOpen.set(false);
                } else {
                  openAddSshForm();
                }
              }}
            />
          </View>
        </View>

        <If when={sshFormOpen()}>
          <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3" testID="ssh-form">
            <View class="flex-row gap-2">
              <ToneInput
                label={t("settings.compute.sshLabel")}
                value={sshLabel()}
                placeholder={t("settings.compute.sshLabelPlaceholder")}
                testID="ssh-label-input"
                class="flex-1"
                onChange={(v) => sshLabel.set(v)}
              />
              <ToneInput
                label={t("settings.compute.sshHost")}
                value={sshHost()}
                placeholder="10.0.0.12"
                testID="ssh-host-input"
                class="flex-1"
                onChange={(v) => sshHost.set(v)}
              />
            </View>
            <View class="flex-row gap-2">
              <ToneInput
                label={t("settings.compute.sshUser")}
                value={sshUser()}
                placeholder="ubuntu"
                testID="ssh-user-input"
                class="flex-1"
                onChange={(v) => sshUser.set(v)}
              />
              <ToneInput
                label={t("settings.compute.sshPort")}
                value={sshPort()}
                placeholder="22"
                testID="ssh-port-input"
                class="w-[120px]"
                onChange={(v) => sshPort.set(v)}
              />
            </View>
            <View class="flex-row items-center justify-end gap-2">
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("common.cancel")}
                onPress={() => sshFormOpen.set(false)}
              />
              <ToneButton
                variant="primary"
                size="sm"
                label={t("common.save")}
                busy={savingSsh()}
                testID="ssh-save-btn"
                onPress={() => void handleSaveSsh()}
              />
            </View>
          </View>
        </If>

        <If
          when={sshNodes().length > 0}
          else={<ToneEmpty title={t("settings.compute.emptySsh")} />}
        >
          <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
            <Each of={sshNodes()} key={(n) => n.id}>
              {(node, idx) => (
                <View
                  class={`min-h-[48px] px-4 py-2.5 flex-row items-center justify-between gap-2 ${idx() < sshNodes().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-sm font-medium text-foreground">
                      {node().label || node().name}
                    </Text>
                    <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                      {`${node().user ? `${node().user}@` : ""}${node().host}:${node().port}`}
                      {node().remoteOs
                        ? ` · ${node().remoteOs}${node().remoteArch ? `/${node().remoteArch}` : ""}`
                        : ""}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <If when={node().reachable !== undefined}>
                      <ToneBadge
                        label={
                          node().reachable
                            ? `${node().latencyMs != null ? `${node().latencyMs}ms` : t("settings.compute.reachable")}`
                            : t("settings.compute.unreachable")
                        }
                        tone={node().reachable ? "success" : "danger"}
                      />
                    </If>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      label={t("settings.compute.probe")}
                      busy={probingId() === node().id}
                      testID={`ssh-probe-${node().id}`}
                      onPress={() => void handleProbeSsh(node().id)}
                    />
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("common.edit")}
                      testID={`ssh-edit-${node().id}`}
                      onPress={() => openEditSshForm(node())}
                    />
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("common.remove")}
                      testID={`ssh-delete-${node().id}`}
                      onPress={() => void handleDeleteSsh(node().id)}
                    />
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}
