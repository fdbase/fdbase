/** ADR-0009 Instance-level `core.connect` state model, reducers, and outbound inventory. */
import type { SshConfigHostEntry, SshTunnelPhase } from "./connectSsh";

export type ConnectDriverId = "connect.lan" | "connect.tailscale" | "connect.cloud" | "connect.self_relay" | "connect.ssh";
export type CloudLifecycleState = "dormant" | "active" | "disabled" | "uninstalled";
export type ConnectionPathKind = "lan" | "tailscale" | "direct_wss" | "relay_official" | "relay_self" | "ssh" | "local_only";
export type DeviceScope = "read" | "chat" | "approve" | "admin.pairing";
export type RemoteConnectSyncState = "idle" | "syncing" | "live" | "offline";
export interface GeneratedPairCodeRecord { pairId: string; uri: string; shortCode: string; urls: readonly string[]; expiresAt: string; }
export interface PendingSasApprovalRequest { grantId: string; deviceName: string; expectedDevicePubkeyB64: string; state: "committed" | "revealed" | "approved" | "aborted"; error?: string | null; }

export interface AuthorizedDeviceRecord {
  id: string; name: string; platform: "ios" | "nsh" | "web" | "cli"; pubkeyFingerprint: string;
  source: string; scopes: readonly DeviceScope[]; status: "active" | "logged_out" | "revoked"; lastSeenAt: string;
}
export interface OutboundEndpointEntry { driverId: ConnectDriverId; host: string; purpose: string; protocol: "wss" | "https" | "ssh"; }
export interface NetcheckDiagnostic {
  checkedAt: string; lanReachable: boolean; tailscaleIp: string | null; directWssRttMs: number | null;
  relayRttMs: number | null; captivePortalSafe: boolean; activePath: ConnectionPathKind; summary: string;
}
export interface PairingConfirmationRequest { hostId: string; hostFingerprint: string; relayHost: string; sourceLabel: string; pairUri: string; }

export interface RemoteConnectState {
  hostId?: string | null; hostSignPubB64?: string | null; offlineOnly?: boolean; identityRecoveryRequired?: boolean;
  serverSyncState?: RemoteConnectSyncState; serverSyncError?: string | null; serverOutboundEndpoints?: readonly OutboundEndpointEntry[] | null;
  masterEnabled: boolean; activePath: ConnectionPathKind; activeRttMs: number | null;
  lanEnabled: boolean; tailscaleEnabled: boolean; tailscaleIp: string | null;
  cloudState: CloudLifecycleState; cloudAccountEmail: string | null; cloudRelayUrlOverride: string;
  selfRelayEnabled: boolean; selfRelayUrl: string; selfRelayToken: string;
  sshEnabled: boolean; sshProfiles: readonly SshConfigHostEntry[]; sshSelectedAlias: string;
  sshLocalPort: number; sshExpectedHostId: string; sshTunnelPhase: SshTunnelPhase; sshTunnelPid?: number | null; sshErrorMessage?: string | null;
  authorizedDevices: readonly AuthorizedDeviceRecord[];
  netcheck: NetcheckDiagnostic | null;
  pendingPairing: PairingConfirmationRequest | null;
  generatedPair?: GeneratedPairCodeRecord | null;
  pendingSasApproval?: PendingSasApprovalRequest | null;
}

export const OFFICIAL_DEFAULT_RELAY_HOST = "relay.fdbase.com";
export const OFFICIAL_CONTROL_HUB_HOST = "connect.fdbase.com";

export function createDefaultRemoteConnectState(): RemoteConnectState {
  return {
    masterEnabled: true, activePath: "lan", activeRttMs: 4,
    lanEnabled: true, tailscaleEnabled: true, tailscaleIp: null,
    cloudState: "dormant", cloudAccountEmail: null, cloudRelayUrlOverride: "",
    selfRelayEnabled: false, selfRelayUrl: "", selfRelayToken: "",
    sshEnabled: false, sshProfiles: [], sshSelectedAlias: "", sshLocalPort: 18080, sshExpectedHostId: "", sshTunnelPhase: "idle",
    authorizedDevices: [], netcheck: null, pendingPairing: null,
  };
}

export const computeEffectiveDriverEnabled = (masterEnabled: boolean, driverSelfEnabled: boolean, driverUninstalled = false): boolean =>
  masterEnabled && driverSelfEnabled && !driverUninstalled;

export const isCloudVisible = (state: RemoteConnectState): boolean => state.cloudState !== "uninstalled";

function extractHost(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try { return new URL(trimmed).host; } catch {
    return trimmed.replace(/^https?:\/\/|^wss?:\/\//, "").split("/")[0] || null;
  }
}

export function computeOutboundEndpointInventory(state: RemoteConnectState): OutboundEndpointEntry[] {
  if (!state.masterEnabled || state.offlineOnly) return [];
  const entries: OutboundEndpointEntry[] = [];
  if (state.serverOutboundEndpoints && state.serverOutboundEndpoints.length > 0) {
    for (const ep of state.serverOutboundEndpoints) {
      if (ep.driverId === "connect.cloud" && state.cloudState !== "active") continue;
      if (ep.driverId === "connect.self_relay" && !state.selfRelayEnabled) continue;
      entries.push(ep);
    }
  } else {
    if (state.cloudState === "active") {
      entries.push({ driverId: "connect.cloud", host: OFFICIAL_CONTROL_HUB_HOST, purpose: "OIDC Device Directory & SAS Doorbell", protocol: "https" });
      const relayHost = extractHost(state.cloudRelayUrlOverride) ?? OFFICIAL_DEFAULT_RELAY_HOST;
      entries.push({
        driverId: "connect.cloud", host: relayHost,
        purpose: state.cloudRelayUrlOverride.trim() ? "Custom E2EE Relay Data Plane" : "Official Zero-Knowledge E2EE Relay",
        protocol: "wss",
      });
    }
    if (state.selfRelayEnabled && state.selfRelayUrl.trim()) {
      const selfHost = extractHost(state.selfRelayUrl);
      if (selfHost) entries.push({ driverId: "connect.self_relay", host: selfHost, purpose: "Self-Hosted Zero-Account Relay", protocol: "wss" });
    }
  }
  if (state.sshEnabled && state.sshSelectedAlias.trim() && state.sshTunnelPhase === "connected") {
    entries.push({ driverId: "connect.ssh", host: state.sshSelectedAlias.trim(), purpose: "OpenSSH -L Loopback Tunnel", protocol: "ssh" });
  }
  return entries;
}

export const applyDailyLogout = (devices: readonly AuthorizedDeviceRecord[], deviceId: string): AuthorizedDeviceRecord[] =>
  devices.map((d) => (d.id === deviceId ? { ...d, status: "logged_out" } : d));

export const applyFullRevoke = (devices: readonly AuthorizedDeviceRecord[], deviceId: string): AuthorizedDeviceRecord[] =>
  devices.map((d) => (d.id === deviceId ? { ...d, status: "revoked" } : d));

export function applyUninstallCloud(state: RemoteConnectState): RemoteConnectState {
  const nextPath: ConnectionPathKind = state.activePath === "relay_official" ? (state.lanEnabled ? "lan" : "local_only") : state.activePath;
  const serverOutboundEndpoints = state.serverOutboundEndpoints ? state.serverOutboundEndpoints.filter((e) => e.driverId !== "connect.cloud") : null;
  return { ...state, cloudState: "uninstalled", cloudAccountEmail: null, cloudRelayUrlOverride: "", activePath: nextPath, serverOutboundEndpoints };
}

export function resolveEffectiveActivePath(state: RemoteConnectState): ConnectionPathKind {
  if (!state.masterEnabled || state.offlineOnly) return "local_only";
  if (state.activePath === "relay_official" && state.cloudState !== "active") {
    if (state.tailscaleEnabled && state.tailscaleIp) return "tailscale";
    return state.lanEnabled ? "lan" : "local_only";
  }
  return state.activePath;
}

export function formatConnectionPathBadge(
  path: ConnectionPathKind,
  rttMs: number | null,
  isEn: boolean,
): { label: string; tone: "neutral" | "accent" | "success" | "warning" } {
  const rtt = typeof rttMs === "number" && rttMs >= 0 ? ` · ${Math.round(rttMs)}ms` : "";
  switch (path) {
    case "lan": return { label: `${isEn ? "Direct · LAN" : "直连 · LAN"}${rtt}`, tone: "success" };
    case "tailscale": return { label: `${isEn ? "Direct · Tailscale" : "直连 · Tailscale"}${rtt}`, tone: "success" };
    case "direct_wss": return { label: `${isEn ? "Direct · WSS" : "直连 · WSS"}${rtt}`, tone: "success" };
    case "relay_official":
    case "relay_self": return { label: `${isEn ? "E2EE Relay" : "E2EE 中继"}${rtt}`, tone: "accent" };
    case "ssh": return { label: `${isEn ? "Direct · SSH" : "直连 · SSH"}${rtt}`, tone: "accent" };
    case "local_only": return { label: isEn ? "Loopback Only · 127.0.0.1" : "仅本机 · 127.0.0.1", tone: "neutral" };
  }
}
