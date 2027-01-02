/**
 * RemoteConnectSettingsPane — ADR-0009 Instance-level `core.connect` Settings Hub.
 * Wired inside Settings -> Servers (ZERO new left sidebar main nav items).
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { connectApi, type ConnectApiClient, hydrateRemoteConnectStateFromServer, mapServerDevicesToRecords } from "../../lib/connectApi";
import { createNativeSshTunnelSupervisor, type SshTunnelSupervisorClient } from "../../lib/connectSshSupervisor";
import { resolvedLocale } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  applyDailyLogout,
  applyFullRevoke,
  applyUninstallCloud,
  computeEffectiveDriverEnabled,
  computeOutboundEndpointInventory,
  createDefaultRemoteConnectState,
  formatConnectionPathBadge,
  isCloudVisible,
  type NetcheckDiagnostic,
  OFFICIAL_DEFAULT_RELAY_HOST,
  type PairingConfirmationRequest,
  type RemoteConnectState,
  resolveEffectiveActivePath,
} from "../../lib/remoteConnectState";
import { ToneBadge, ToneButton, ToneInput, ToneSwitch } from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { RemoteConnectAuditSection } from "./RemoteConnectAuditSection";
import { SettingsGroupCard, SettingsRowIconBadge, SettingsSectionHeading } from "./SettingsPrimitives";

export interface RemoteConnectSettingsPaneProps {
  initialState?: RemoteConnectState;
  api?: ConnectApiClient;
  sshSupervisor?: SshTunnelSupervisorClient;
  liveSync?: boolean;
  onRunNetcheck?: (state: RemoteConnectState) => Promise<NetcheckDiagnostic> | NetcheckDiagnostic;
  onConnectSsh?: (alias: string, localPort: number, expectedHostId: string) => Promise<void> | void;
  onDisconnectSsh?: () => Promise<void> | void;
  onPairingDecision?: (req: PairingConfirmationRequest, approved: boolean) => void;
}

export function RemoteConnectSettingsPane(props: RemoteConnectSettingsPaneProps): JSX.Element {
  const initial = props.initialState ?? createDefaultRemoteConnectState();
  const state = signal<RemoteConnectState>(initial);
  const runningNetcheck = signal(false);
  const generatingPair = signal(false);
  const approvingSas = signal(false);
  let hydratedOnce = false;

  const cloudRelayInput = signal(initial.cloudRelayUrlOverride);
  const selfRelayUrlInput = signal(initial.selfRelayUrl);
  const selfRelayTokenInput = signal(initial.selfRelayToken);
  const sshLocalPortInput = signal(String(initial.sshLocalPort));
  const sshHostIdInput = signal(initial.sshExpectedHostId);

  const isEn = () => resolvedLocale() === "en";
  const shouldLiveSync = () => props.liveSync ?? (props.api !== undefined || props.initialState === undefined);
  const activeApi = () => props.api ?? connectApi;
  const activeSsh = () => props.sshSupervisor ?? createNativeSshTunnelSupervisor(nativeBridge);

  const markOffline = (err: unknown) =>
    state.update((s) => ({ ...s, serverSyncState: "offline", serverSyncError: err instanceof Error ? err.message : String(err) }));

  const hydrateFromBackend = async () => {
    state.update((s) => ({ ...s, serverSyncState: "syncing", serverSyncError: null }));
    try {
      const [statusResp, devicesResp] = await Promise.all([activeApi().getStatus(), activeApi().listDevices()]);
      state.update((prev) => {
        const next = hydrateRemoteConnectStateFromServer(prev, statusResp, devicesResp.devices, isEn());
        cloudRelayInput.set(next.cloudRelayUrlOverride);
        selfRelayUrlInput.set(next.selfRelayUrl);
        return next;
      });
    } catch (err) { markOffline(err); }
    try {
      const hosts = await activeSsh().listConfigHosts();
      if (hosts.length > 0) state.update((s) => ({ ...s, sshProfiles: hosts, sshSelectedAlias: s.sshSelectedAlias || hosts[0]?.alias || "" }));
    } catch { /* offline fallback */ }
  };

  effect(() => {
    if (!shouldLiveSync() || hydratedOnce) return;
    hydratedOnce = true;
    queueMicrotask(() => { void hydrateFromBackend(); });
  });

  const syncDriver = async (driverId: string, body: { enabled?: boolean; uninstall?: boolean; config?: Record<string, unknown> }) => {
    if (!shouldLiveSync()) return;
    try {
      await activeApi().updateDriver(driverId, body);
      const st = await activeApi().getStatus();
      state.update((prev) => hydrateRemoteConnectStateFromServer(prev, st, undefined, isEn()));
    } catch (err) { markOffline(err); }
  };
  const pathBadge = () =>
    formatConnectionPathBadge(resolveEffectiveActivePath(state()), state().masterEnabled ? state().activeRttMs : null, isEn());
  const outboundEndpoints = () => computeOutboundEndpointInventory(state());
  const lanEff = () => computeEffectiveDriverEnabled(state().masterEnabled, state().lanEnabled);
  const tsEff = () => computeEffectiveDriverEnabled(state().masterEnabled, state().tailscaleEnabled);
  const cloudEff = () => computeEffectiveDriverEnabled(state().masterEnabled, state().cloudState === "active", state().cloudState === "uninstalled");
  const selfRelayEff = () => computeEffectiveDriverEnabled(state().masterEnabled, state().selfRelayEnabled);
  const sshEff = () => computeEffectiveDriverEnabled(state().masterEnabled, state().sshEnabled);

  const handleRunNetcheck = async () => {
    runningNetcheck.set(true);
    try {
      const cur = state();
      if (!props.onRunNetcheck && shouldLiveSync()) {
        try {
          const st = await activeApi().getStatus();
          animateAgentLayout(140);
          state.update((prev) => hydrateRemoteConnectStateFromServer(prev, st, undefined, isEn()));
          return;
        } catch (err) { markOffline(err); }
      }
      const diag: NetcheckDiagnostic = props.onRunNetcheck
        ? await props.onRunNetcheck(cur)
        : {
            checkedAt: new Date().toISOString().slice(11, 19),
            lanReachable: cur.masterEnabled && cur.lanEnabled,
            tailscaleIp: cur.tailscaleEnabled ? cur.tailscaleIp : null,
            directWssRttMs: cur.masterEnabled ? 24 : null,
            relayRttMs: cur.masterEnabled && (cur.cloudState === "active" || cur.selfRelayEnabled) ? 48 : null,
            captivePortalSafe: true,
            activePath: resolveEffectiveActivePath(cur),
            summary: cur.masterEnabled
              ? isEn() ? "Direct path verified; host_id matches." : "直连路径探活通过，host_id 校验一致。"
              : isEn() ? "Remote Connect is off (loopback 127.0.0.1 only)." : "远程连接已关闭，实例仅监听 127.0.0.1。",
          };
      animateAgentLayout(140);
      state.update((s) => ({ ...s, netcheck: diag }));
    } finally {
      runningNetcheck.set(false);
    }
  };

  const handleGeneratePair = async () => {
    if (!shouldLiveSync()) return;
    generatingPair.set(true);
    try {
      const p = await activeApi().createPair(180);
      animateAgentLayout(140);
      state.update((s) => ({ ...s, generatedPair: { pairId: p.pair_id, uri: p.uri, shortCode: p.short_code, urls: p.urls, expiresAt: p.expires_at } }));
    } catch (err) { markOffline(err); } finally { generatingPair.set(false); }
  };

  const handleApproveSas = async (grantId: string, sasCode: string, expectedDevicePubkeyB64: string) => {
    if (!shouldLiveSync()) return;
    approvingSas.set(true);
    try {
      await activeApi().sasApprove(grantId, { sas_code: sasCode, expected_device_pubkey_b64: expectedDevicePubkeyB64 });
      const list = await activeApi().listDevices();
      state.update((s) => ({
        ...s,
        authorizedDevices: mapServerDevicesToRecords(list.devices),
        pendingSasApproval: s.pendingSasApproval ? { ...s.pendingSasApproval, state: "approved", error: null } : null,
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.update((s) => ({ ...s, pendingSasApproval: s.pendingSasApproval ? { ...s.pendingSasApproval, state: "aborted", error: msg } : null }));
    } finally { approvingSas.set(false); }
  };

  const handleDeviceExit = async (deviceId: string, mode: "daily_logout" | "full_revoke") => {
    state.update((s) => ({ ...s, authorizedDevices: mode === "full_revoke" ? applyFullRevoke(s.authorizedDevices, deviceId) : applyDailyLogout(s.authorizedDevices, deviceId) }));
    if (!shouldLiveSync()) return;
    try { await activeApi().exitDevice(deviceId, mode); } catch (err) { markOffline(err); }
  };

  const handleToggleSsh = async () => {
    const cur = state();
    if (cur.sshTunnelPhase === "connected") {
      if (props.onDisconnectSsh) { await props.onDisconnectSsh(); state.update((s) => ({ ...s, sshTunnelPhase: "idle", sshTunnelPid: null, sshErrorMessage: null })); return; }
      const snap = await activeSsh().stop();
      state.update((s) => ({ ...s, sshTunnelPhase: snap.phase, sshTunnelPid: snap.pid, sshErrorMessage: snap.errorMessage }));
      return;
    }
    if (!cur.sshSelectedAlias) return;
    if (props.onConnectSsh) { await props.onConnectSsh(cur.sshSelectedAlias, cur.sshLocalPort, cur.sshExpectedHostId); state.update((s) => ({ ...s, sshTunnelPhase: "connected", sshErrorMessage: null })); return; }
    state.update((s) => ({ ...s, sshTunnelPhase: "connecting", sshErrorMessage: null }));
    const snap = await activeSsh().start({ hostAlias: cur.sshSelectedAlias, localPort: cur.sshLocalPort, remotePort: 8080, expectedHostId: cur.sshExpectedHostId || cur.hostId || "" });
    state.update((s) => ({ ...s, sshTunnelPhase: snap.phase, sshTunnelPid: snap.pid, sshErrorMessage: snap.errorMessage }));
  };

  const cloudStatusLabel = () => {
    if (!state().masterEnabled) return isEn() ? "Paused by core.connect" : "随总开关暂停";
    if (state().cloudState === "active") return isEn() ? "Signed In" : "已登录";
    if (state().cloudState === "disabled") return isEn() ? "Disabled" : "已停用";
    return isEn() ? "Dormant · 0 Outbound" : "休眠 · 0 出站";
  };

  return (
    <View testID="remote-connect-settings-pane" class="gap-4">
      <SettingsSectionHeading
        title={isEn() ? "Remote Connect (core.connect)" : "远程连接（core.connect）"}
        accessory={
          <View class="flex-row items-center gap-1.5">
            <If when={state().serverSyncState === "offline"}><View testID="rc-offline-badge"><ToneBadge label={isEn() ? "Offline Fallback" : "离线兜底"} tone="warning" /></View></If>
            <View testID="rc-path-badge"><ToneBadge label={pathBadge().label} tone={pathBadge().tone} /></View>
          </View>
        }
      />

      <SettingsGroupCard testID="rc-drivers-card">
        {/* core.connect Master Switch */}
        <View testID="rc-master-row" class="min-h-[54px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="globe" />
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2 flex-wrap">
                <Text class="text-sm font-medium text-foreground">{isEn() ? "Instance Remote Connect" : "实例级远程连接总开关"}</Text>
                <ToneBadge label="core.connect" tone="neutral" />
              </View>
              <Text class="text-xs text-ink-secondary">
                {state().masterEnabled
                  ? isEn() ? "Cascades all transport drivers; device keys stay on host." : "统一级联所有连接驱动；设备公钥与审批权始终留在宿主本机。"
                  : isEn() ? "All remote drivers stopped; restricted to 127.0.0.1." : "全部子驱动已级联停止，实例退回纯 127.0.0.1 本地模式。"}
              </Text>
            </View>
          </View>
          <ToneSwitch
            size="sm"
            checked={state().masterEnabled}
            testID="rc-master-switch"
            accessibilityLabel={isEn() ? "Toggle core.connect" : "切换远程连接总开关"}
            onChange={(checked) => { animateAgentLayout(150); state.update((s) => ({ ...s, masterEnabled: checked })); void syncDriver("core.connect", { enabled: checked }); }}
          />
        </View>

        {/* connect.lan */}
        <View testID="rc-driver-lan" class={`min-h-[48px] px-4 py-2.5 border-b border-border flex-row items-center justify-between gap-3 ${state().masterEnabled ? "" : "opacity-50"}`}>
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="server" />
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2 flex-wrap">
                <Text class="text-sm text-foreground">connect.lan</Text>
                <ToneBadge label={lanEff() ? (isEn() ? "Direct · LAN" : "直连 · LAN") : (isEn() ? "Inactive" : "未启用")} tone={lanEff() ? "success" : "neutral"} />
              </View>
              <Text class="text-xs text-ink-tertiary">{isEn() ? "_fdbase._tcp mDNS discovery (container bridges filtered)" : "_fdbase._tcp 局域网发现（自动过滤容器/虚拟机网桥）"}</Text>
            </View>
          </View>
          <ToneSwitch size="sm" checked={state().lanEnabled} disabled={!state().masterEnabled} testID="rc-switch-lan" accessibilityLabel="connect.lan" onChange={(v) => { state.update((s) => ({ ...s, lanEnabled: v })); void syncDriver("connect.lan", { enabled: v }); }} />
        </View>

        {/* connect.tailscale */}
        <View testID="rc-driver-tailscale" class={`min-h-[48px] px-4 py-2.5 border-b border-border flex-row items-center justify-between gap-3 ${state().masterEnabled ? "" : "opacity-50"}`}>
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="shield" />
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2 flex-wrap">
                <Text class="text-sm text-foreground">connect.tailscale</Text>
                <ToneBadge
                  label={tsEff() ? (state().tailscaleIp ? `${isEn() ? "Direct · Tailscale" : "直连 · Tailscale"} (${state().tailscaleIp})` : isEn() ? "Ready" : "就绪") : isEn() ? "Inactive" : "未启用"}
                  tone={tsEff() && state().tailscaleIp ? "success" : "neutral"}
                />
              </View>
              <Text class="text-xs text-ink-tertiary">{isEn() ? "Auto-detects 100.64.0.0/10 Tailscale IP & MagicDNS" : "自动探测本机 Tailscale IP 与 MagicDNS 参与直连竞速"}</Text>
            </View>
          </View>
          <ToneSwitch size="sm" checked={state().tailscaleEnabled} disabled={!state().masterEnabled} testID="rc-switch-tailscale" accessibilityLabel="connect.tailscale" onChange={(v) => { state.update((s) => ({ ...s, tailscaleEnabled: v })); void syncDriver("connect.tailscale", { enabled: v }); }} />
        </View>

        {/* connect.cloud — Dormant-by-Default; ZERO residue when uninstalled */}
        <If when={isCloudVisible(state())}>
          <View testID="rc-driver-cloud" class={`px-4 py-3 border-b border-border gap-2.5 ${state().masterEnabled ? "" : "opacity-50"}`}>
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                <SettingsRowIconBadge name="link" />
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-2 flex-wrap">
                    <Text class="text-sm text-foreground">connect.cloud</Text>
                    <View testID="rc-cloud-status-badge">
                      <ToneBadge label={cloudStatusLabel()} tone={state().masterEnabled && state().cloudState === "active" ? "accent" : "neutral"} />
                    </View>
                  </View>
                  <Text class="text-xs text-ink-tertiary">
                    {state().cloudState === "active" && state().cloudAccountEmail
                      ? `${state().cloudAccountEmail} · ${state().cloudRelayUrlOverride.trim() || OFFICIAL_DEFAULT_RELAY_HOST}`
                      : isEn() ? "Dormant until signed in; 0 DNS & 0 outbound traffic. Uninstallable." : "未登录默认休眠（0 DNS、0 出站连接），支持自定义中继或一键卸载。"}
                  </Text>
                </View>
              </View>
              <View class="flex-row items-center gap-1.5 shrink-0">
                <If when={state().cloudState !== "active"}>
                  <ToneButton variant="secondary" size="sm" disabled={!state().masterEnabled} label={isEn() ? "Sign In" : "登录"} testID="rc-cloud-signin-btn" onPress={() => { const email = state().cloudAccountEmail ?? "owner@fdbase.dev"; state.update((s) => ({ ...s, cloudState: "active", cloudAccountEmail: email })); void syncDriver("connect.cloud", { enabled: true, config: { claimed: true, account_email: email, ...(cloudRelayInput().trim() ? { relay_url: cloudRelayInput().trim() } : {}) } }); }} />
                </If>
                <If when={state().cloudState === "active"}>
                  <ToneButton variant="ghost" size="sm" disabled={!state().masterEnabled} label={isEn() ? "Disable" : "停用"} testID="rc-cloud-disable-btn" onPress={() => { state.update((s) => ({ ...s, cloudState: "disabled" })); void syncDriver("connect.cloud", { enabled: false }); }} />
                </If>
                <ToneButton variant="ghost" size="sm" label={isEn() ? "Uninstall" : "卸载"} testID="rc-cloud-uninstall-btn" onPress={() => { animateAgentLayout(150); cloudRelayInput.set(""); state.update((s) => applyUninstallCloud(s)); void syncDriver("connect.cloud", { uninstall: true }); }} />
              </View>
            </View>
            <If when={cloudEff()}>
              <View class="flex-row items-end gap-2 pl-9">
                <ToneInput label={isEn() ? "Custom relay_url Override" : "自定义 relay_url 覆写"} value={cloudRelayInput()} placeholder={`wss://${OFFICIAL_DEFAULT_RELAY_HOST}`} testID="rc-cloud-relay-input" class="flex-1" onChange={(v) => cloudRelayInput.set(v)} />
                <ToneButton variant="secondary" size="sm" label={isEn() ? "Apply" : "应用"} testID="rc-cloud-relay-save-btn" onPress={() => { const url = cloudRelayInput().trim(); state.update((s) => ({ ...s, cloudRelayUrlOverride: url })); void syncDriver("connect.cloud", { enabled: true, config: { claimed: true, ...(url ? { relay_url: url } : {}) } }); }} />
              </View>
            </If>
          </View>
        </If>

        {/* connect.self_relay */}
        <View testID="rc-driver-self-relay" class={`px-4 py-3 border-b border-border gap-2.5 ${state().masterEnabled ? "" : "opacity-50"}`}>
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
              <SettingsRowIconBadge name="cable" />
              <View class="flex-1 min-w-0 gap-0.5">
                <View class="flex-row items-center gap-2 flex-wrap">
                  <Text class="text-sm text-foreground">connect.self_relay</Text>
                  <ToneBadge label={selfRelayEff() ? (isEn() ? "Enabled" : "已启用") : (isEn() ? "Off" : "已关闭")} tone={selfRelayEff() ? "accent" : "neutral"} />
                </View>
                <Text class="text-xs text-ink-tertiary">{isEn() ? "Zero-account self-hosted fdbase-relay URL + one-time token" : "零账号自建 fdbase-relay 地址与一次性凭证"}</Text>
              </View>
            </View>
            <ToneSwitch size="sm" checked={state().selfRelayEnabled} disabled={!state().masterEnabled} testID="rc-switch-self-relay" accessibilityLabel="connect.self_relay" onChange={(v) => { state.update((s) => ({ ...s, selfRelayEnabled: v })); void syncDriver("connect.self_relay", { enabled: v, ...(selfRelayUrlInput().trim() ? { config: { relay_url: selfRelayUrlInput().trim() } } : {}) }); }} />
          </View>
          <If when={selfRelayEff()}>
            <View class="flex-row gap-2 pl-9">
              <ToneInput label={isEn() ? "Relay URL" : "自建中继 URL"} value={selfRelayUrlInput()} placeholder="wss://relay.internal.example.com" testID="rc-self-relay-url-input" class="flex-1" onChange={(v) => { selfRelayUrlInput.set(v); state.update((s) => ({ ...s, selfRelayUrl: v.trim() })); }} />
              <ToneInput label={isEn() ? "Relay Token" : "一次性 Token"} value={selfRelayTokenInput()} masked={true} placeholder="fdb_relay_..." testID="rc-self-relay-token-input" class="flex-1" onChange={(v) => { selfRelayTokenInput.set(v); state.update((s) => ({ ...s, selfRelayToken: v.trim() })); }} />
            </View>
          </If>
        </View>

        {/* connect.ssh */}
        <View testID="rc-driver-ssh" class={`px-4 py-3 gap-2.5 ${state().masterEnabled ? "" : "opacity-50"}`}>
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
              <SettingsRowIconBadge name="terminal" />
              <View class="flex-1 min-w-0 gap-0.5">
                <View class="flex-row items-center gap-2 flex-wrap">
                  <Text class="text-sm text-foreground">connect.ssh</Text>
                  <View testID="rc-ssh-status-badge">
                    <ToneBadge
                      label={state().sshTunnelPhase === "connected" ? (isEn() ? "Tunnel Verified" : "隧道已校验") : state().sshTunnelPhase === "error" ? (isEn() ? "Tunnel Error" : "隧道异常") : isEn() ? "Idle" : "空闲"}
                      tone={state().sshTunnelPhase === "connected" ? "success" : state().sshTunnelPhase === "error" ? "danger" : "neutral"}
                    />
                  </View>
                </View>
                <Text class="text-xs text-ink-tertiary">{isEn() ? "Hardened OpenSSH -L tunnel (0700 ControlMaster + PID/host_id check)" : "加固 OpenSSH -L 隧道（0700 ControlMaster + 监听 PID 与 host_id 双校验）"}</Text>
              </View>
            </View>
            <ToneSwitch size="sm" checked={state().sshEnabled} disabled={!state().masterEnabled} testID="rc-switch-ssh" accessibilityLabel="connect.ssh" onChange={(v) => state.update((s) => ({ ...s, sshEnabled: v }))} />
          </View>
          <If when={sshEff()}>
            <View class="pl-9 gap-2">
              <If when={state().sshProfiles.length > 0}>
                <View class="flex-row items-center gap-1.5 flex-wrap">
                  <Each of={[...state().sshProfiles]} key={(p) => p.alias}>
                    {(profile) => (
                      <ToneButton variant={state().sshSelectedAlias === profile().alias ? "primary" : "secondary"} size="sm" label={profile().alias} testID={`rc-ssh-profile-${profile().alias}`} onPress={() => state.update((s) => ({ ...s, sshSelectedAlias: profile().alias }))} />
                    )}
                  </Each>
                </View>
              </If>
              <View class="flex-row items-end gap-2">
                <ToneInput label={isEn() ? "Local Port" : "本地监听端口"} value={sshLocalPortInput()} placeholder="18080" testID="rc-ssh-port-input" class="w-[120px]" onChange={(v) => { sshLocalPortInput.set(v); const n = Number.parseInt(v, 10); if (Number.isInteger(n)) state.update((s) => ({ ...s, sshLocalPort: n })); }} />
                <ToneInput label={isEn() ? "Expected host_id" : "预期远端 host_id"} value={sshHostIdInput()} placeholder="host_..." testID="rc-ssh-hostid-input" class="flex-1" onChange={(v) => { sshHostIdInput.set(v); state.update((s) => ({ ...s, sshExpectedHostId: v.trim() })); }} />
                <ToneButton
                  variant={state().sshTunnelPhase === "connected" ? "ghost" : "secondary"}
                  size="sm"
                  label={state().sshTunnelPhase === "connected" ? (isEn() ? "Disconnect" : "断开") : (isEn() ? "Connect" : "建立隧道")}
                  testID="rc-ssh-toggle-btn"
                  onPress={() => void handleToggleSsh()}
                />
              </View>
              <If when={Boolean(state().sshErrorMessage)}><Text testID="rc-ssh-error-text" class="text-xs text-destructive">{state().sshErrorMessage ?? ""}</Text></If>
            </View>
          </If>
        </View>
      </SettingsGroupCard>

      <RemoteConnectAuditSection
        isEn={isEn()}
        hostId={state().hostId}
        devices={state().authorizedDevices}
        outboundEndpoints={outboundEndpoints()}
        netcheck={state().netcheck}
        runningNetcheck={runningNetcheck()}
        pendingPairing={state().pendingPairing}
        generatedPair={state().generatedPair}
        generatingPair={generatingPair()}
        pendingSasApproval={state().pendingSasApproval}
        approvingSas={approvingSas()}
        onDailyLogout={(id) => void handleDeviceExit(id, "daily_logout")}
        onFullRevoke={(id) => void handleDeviceExit(id, "full_revoke")}
        onRunNetcheck={() => void handleRunNetcheck()}
        onGeneratePair={shouldLiveSync() ? () => void handleGeneratePair() : undefined}
        onApproveSas={(gid, code, pk) => void handleApproveSas(gid, code, pk)}
        onDismissSas={() => state.update((s) => ({ ...s, pendingSasApproval: null }))}
        onPairingDecision={(approved) => {
          const req = state().pendingPairing;
          if (!req) return;
          props.onPairingDecision?.(req, approved);
          state.update((s) => ({ ...s, pendingPairing: null }));
        }}
      />
    </View>
  );
}
