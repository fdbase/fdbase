/**
 * ComputeSettingsPane — Clean Codync grouped rows for Compute Node, SSH remote nodes,
 * Trusted Network Proxy & Custom CA, and Enterprise Policy Lock surfacing (ZC-23, ZC-30, ZC-32).
 */
import { computed, effect, type JSX, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { type MessageKey, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServer, activeServerId, pushToast } from "../../lib/store";
import type {
  ComputeNodeStatus,
  NetworkProxyStateResponse,
  ServerProfile,
  SshNodeInfo,
} from "../../lib/types";
import { G2, ToneBadge, ToneButton, ToneEmpty, ToneIcon, ToneInput, ToneSwitch } from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";

const ALL_CAPABILITIES: { id: string; labelKey?: MessageKey; literal?: string }[] = [
  { id: "local_cli", labelKey: "settings.compute.cap.local_cli" },
  { id: "local_llm", labelKey: "settings.compute.cap.local_llm" },
  { id: "audio_transcribe", labelKey: "settings.compute.cap.audio_transcribe" },
  { id: "worktree_exec", literal: "Worktree" },
];

export interface ComputePolicyLocks {
  computeLocked: boolean;
  localCliLocked: boolean;
  localLlmLocked: boolean;
  anyLocked: boolean;
}

/** Resolves enterprise server policy locks for Compute Node, Local CLI, and Local LLM (ZC-30). */
export function resolveComputePolicyLocks(server: ServerProfile | null): ComputePolicyLocks {
  const computeLocked = Boolean(server && server.allowComputeNode === false);
  const localCliLocked = Boolean(server && server.allowLocalCli === false);
  const localLlmLocked = Boolean(server && server.allowLocalLlm === false);
  return {
    computeLocked,
    localCliLocked,
    localLlmLocked,
    anyLocked: computeLocked || localCliLocked || localLlmLocked,
  };
}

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

  // Add / Edit SSH Host form signals
  const sshFormOpen = signal(false);
  const editingSshId = signal<string | null>(null);
  const sshLabel = signal("");
  const sshHost = signal("");
  const sshPort = signal("22");
  const sshUser = signal("root");
  const savingSsh = signal(false);

  // Trusted Network Proxy & Custom CA (ZC-23 / ZC-32)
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

  const locks = computed(() => resolveComputePolicyLocks(activeServer()));

  const loadData = async () => {
    const [ns, ssh, proxyRes] = await Promise.all([
      nativeBridge.nodeStatus(activeServerId()).catch(() => status()),
      nativeBridge.sshList().catch(() => [] as SshNodeInfo[]),
      nativeBridge.networkProxyGet().catch(() => proxyState()),
    ]);
    status.set(ns);
    const derivedCaps = extractSelectedCaps(ns);
    if (derivedCaps.length > 0) selectedCaps.set(derivedCaps);
    if (ns.nodeSlug) nodeName.set(ns.nodeSlug);
    sshNodes.set(ssh);
    proxyState.set(proxyRes);
    proxyEnabled.set(Boolean(proxyRes.config.enabled));
    httpProxy.set(proxyRes.config.httpProxy ?? "");
    httpsProxy.set(proxyRes.config.httpsProxy ?? "");
    noProxy.set(proxyRes.config.noProxy ?? "");
    customCaPath.set(proxyRes.config.customCaPath ?? "");
  };

  effect(() => {
    void activeServerId();
    void loadData();
  });

  const isCapLocked = (capId: string): boolean => {
    const l = locks();
    if (l.computeLocked) return true;
    if (capId === "local_cli" && l.localCliLocked) return true;
    if (capId === "local_llm" && l.localLlmLocked) return true;
    return false;
  };

  const toggleCap = async (capId: string) => {
    if (isCapLocked(capId)) return;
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
    if (locks().computeLocked) return;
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
    if (locks().computeLocked) return;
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
    const port =
      Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 22;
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

  const handlePickCaFile = async () => {
    try {
      const picked = await FileDialog.openFile();
      if (picked) {
        const path = Array.isArray(picked) ? picked[0] : picked;
        if (typeof path === "string" && path) customCaPath.set(path);
      }
    } catch {
      // cancelled or headless
    }
  };

  const handleSaveProxy = async () => {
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
      pushToast({
        title: t("settings.network.savedToast"),
        description: t("settings.network.reconnectNotice"),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("settings.network.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingProxy.set(false);
    }
  };

  return (
    <View testID="compute-settings-pane" class="gap-5">
      <View class="flex-row items-center gap-2">
        <Text class="text-2xl font-semibold text-foreground">{t("settings.compute.title")}</Text>
        <ToneBadge label={t("settings.scope.localMachineBadge")} tone="neutral" />
      </View>

      {/* Enterprise Policy Lock Notice (ZC-30) */}
      <If when={locks().anyLocked}>
        <View
          testID="compute-policy-lock-banner"
          style={G2}
          class="rounded-lg bg-warning/12 px-4 py-3 flex-row items-center gap-2.5"
        >
          <ToneIcon name="lock" size={15} class="tint-attention shrink-0" />
          <View class="flex-1 gap-0.5">
            <Text class="text-sm font-medium text-attention">
              {t("settings.scope.edgePolicyLocked")}
            </Text>
            <Text class="text-xs text-ink-secondary">
              {`${activeServer()?.name ?? ""}: allowComputeNode=${String(!locks().computeLocked)}, allowLocalCli=${String(!locks().localCliLocked)}, allowLocalLlm=${String(!locks().localLlmLocked)}`}
            </Text>
          </View>
        </View>
      </If>

      <View style={G2} class="rounded-xl bg-surface overflow-hidden">
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2 flex-wrap">
            <Text class="text-sm font-medium text-foreground">
              {t("settings.compute.enableLocal")}
            </Text>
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
              disabled={locks().computeLocked}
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
                  disabled={isCapLocked(cap().id)}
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
              readonly={locks().computeLocked}
              placeholder="mac-workstation"
              testID="compute-node-name-input"
              class="flex-1"
              onChange={(v) => nodeName.set(v)}
            />
            <ToneInput
              label={t("settings.compute.nodeToken")}
              value={nodeToken()}
              readonly={locks().computeLocked}
              masked={true}
              revealToggle={true}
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
              disabled={locks().computeLocked}
              testID="compute-node-bind-btn"
              onPress={() => void handleBind()}
            />
          </View>
        </View>
      </View>

      {/* Trusted Network Proxy & Custom CA (ZC-23 / ZC-32) */}
      <View
        testID="compute-network-proxy-card"
        style={G2}
        class="rounded-xl bg-surface overflow-hidden"
      >
        <View class="px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2 flex-wrap">
            <Text class="text-sm font-semibold text-foreground">{t("settings.network.title")}</Text>
            <ToneBadge
              label={t("settings.runtime.configEpoch", { epoch: proxyState().configEpoch })}
              tone="neutral"
            />
            <ToneBadge label={t("settings.runtime.scope.reconnect_required")} tone="warning" />
          </View>
          <ToneSwitch
            checked={proxyEnabled()}
            accessibilityLabel={t("settings.network.enableProxy")}
            testID="compute-proxy-enabled-switch"
            onChange={(checked) => proxyEnabled.set(checked)}
          />
        </View>

        <View class="p-4 gap-3">
          <View class="flex-row gap-2">
            <ToneInput
              label={t("settings.network.httpProxyLabel")}
              value={httpProxy()}
              placeholder="http://127.0.0.1:7890"
              testID="compute-http-proxy-input"
              class="flex-1"
              onChange={(v) => httpProxy.set(v)}
            />
            <ToneInput
              label={t("settings.network.httpsProxyLabel")}
              value={httpsProxy()}
              placeholder="http://127.0.0.1:7890"
              testID="compute-https-proxy-input"
              class="flex-1"
              onChange={(v) => httpsProxy.set(v)}
            />
          </View>
          <ToneInput
            label={t("settings.network.noProxyLabel")}
            value={noProxy()}
            placeholder={t("settings.network.noProxyPlaceholder")}
            testID="compute-no-proxy-input"
            onChange={(v) => noProxy.set(v)}
          />
          <View class="flex-row items-end gap-2">
            <ToneInput
              label={t("settings.network.customCaLabel")}
              value={customCaPath()}
              placeholder={t("settings.network.customCaPlaceholder")}
              testID="compute-custom-ca-input"
              class="flex-1"
              onChange={(v) => customCaPath.set(v)}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.network.chooseCaFile")}
              onPress={() => void handlePickCaFile()}
            />
          </View>
          <View class="flex-row items-center justify-between gap-2 pt-1">
            <Text class="text-xs text-ink-tertiary flex-1">
              {t("settings.network.reconnectNotice")}
            </Text>
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.network.save")}
              busy={savingProxy()}
              testID="compute-proxy-save-btn"
              onPress={() => void handleSaveProxy()}
            />
          </View>
        </View>
      </View>

      {/* SSH Remote Nodes */}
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
          <View style={G2} class="rounded-xl bg-surface p-4 gap-3" testID="ssh-form">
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

        <If when={sshNodes().length > 0} else={<ToneEmpty title={t("settings.compute.emptySsh")} />}>
          <View style={G2} class="rounded-xl bg-surface overflow-hidden">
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
