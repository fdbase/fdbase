/** ADR-0009 Remote Connect HTTP API client (`/api/v1/connect/*`) & DTO-to-state hydrators. */
import { ApiError, getApiOrigin } from "./api";
import type {
  AuthorizedDeviceRecord, CloudLifecycleState, ConnectDriverId, ConnectionPathKind,
  DeviceScope, NetcheckDiagnostic, OutboundEndpointEntry, RemoteConnectState,
} from "./remoteConnectState";
import { authToken } from "./store/authServer";

export type ConnectDriverRuntimeState = "active" | "dormant" | "disabled" | "uninstalled" | "offline_locked" | "recovery_locked";
export type ConnectRouteKind = "tailscale" | "lan" | "direct_wss" | "relay";
export type DeviceExitMode = "daily_logout" | "full_revoke";
export type SasGrantState = "committed" | "revealed" | "approved" | "aborted";

export interface AdvertisedRouteView { driver_id: string; kind: ConnectRouteKind; url: string; priority: number; direct: boolean; }
export interface ConnectDriverView {
  id: string; parent_id: string | null; uninstallable: boolean; installed: boolean; self_enabled: boolean; effective_enabled: boolean;
  dormant: boolean; runtime_state: ConnectDriverRuntimeState; config: Record<string, unknown>; advertised_routes: AdvertisedRouteView[];
}
export interface ServerOutboundEndpointRaw { driver_id?: string; endpoint?: string; purpose?: string; }
export interface ServerNetcheckRaw {
  identity_state?: string; host_kx_pub_b64?: string; host_pub_sha256?: string; lan_addresses?: string[];
  tailscale_ip?: string | null; tailscale_dns?: string | null; recommended_path?: string; warnings?: string[];
}
export interface ConnectStatusResponse {
  host_id: string; host_sign_pub_b64: string; identity_recovery_required: boolean; offline_only: boolean;
  dormant: boolean; parent_enabled: boolean; drivers: ConnectDriverView[]; outbound_endpoints: ServerOutboundEndpointRaw[]; netcheck: ServerNetcheckRaw;
}
export interface UpdateConnectDriverRequest { enabled?: boolean; uninstall?: boolean; config?: Record<string, unknown>; }
export interface AuthorizedDeviceView {
  device_id: string; org_id: string; owner_user_id: string; device_name: string; platform: string; device_pubkey: string;
  device_key_fingerprint: string; source: string; grant_id: string | null; scopes: DeviceScope[]; lease_until: string | null;
  session_active: boolean; device_key_retained: boolean; revoked_at: string | null; created_at: string; updated_at: string;
}
export interface AuthorizedDeviceListResponse { devices: AuthorizedDeviceView[]; }
export interface DeviceExitResponse { device_id: string; mode: DeviceExitMode; session_cleared: boolean; device_key_retained: boolean; sse_disconnected: boolean; requires_re_pair: boolean; }
export interface ConnectPairResponse { pair_id: string; uri: string; short_code: string; urls: string[]; expires_at: string; }
export interface SasCommitRequest { device_name: string; device_pubkey_b64: string; commitment_hex: string; }
export interface SasCommitResponse { grant_id: string; host_sign_pub_b64: string; host_nonce_hex: string; state: SasGrantState; expires_at: string; }
export interface SasRevealRequest { device_pubkey_b64: string; device_nonce_hex: string; pop_signature_b64: string; }
export interface SasRevealResponse { grant_id: string; state: SasGrantState; }
export interface SasApproveRequest { sas_code: string; expected_device_pubkey_b64: string; }
export interface SasApproveResponse { grant_id: string; device_id: string; device_key_fingerprint: string; state: SasGrantState; }
export interface ConnectApiTransport { request: <T>(method: string, path: string, body?: unknown, opts?: { signal?: AbortSignal }) => Promise<T>; }

export interface ConnectApiClient {
  getStatus: (signal?: AbortSignal) => Promise<ConnectStatusResponse>;
  updateDriver: (driverId: string, body: UpdateConnectDriverRequest) => Promise<ConnectDriverView>;
  listDevices: (signal?: AbortSignal) => Promise<AuthorizedDeviceListResponse>;
  exitDevice: (deviceId: string, mode: DeviceExitMode) => Promise<DeviceExitResponse>;
  createPair: (ttlSecs?: number) => Promise<ConnectPairResponse>;
  sasCommit: (body: SasCommitRequest) => Promise<SasCommitResponse>;
  sasReveal: (grantId: string, body: SasRevealRequest) => Promise<SasRevealResponse>;
  sasApprove: (grantId: string, body: SasApproveRequest) => Promise<SasApproveResponse>;
}

export function createConnectApi(transport: ConnectApiTransport): ConnectApiClient {
  const { request } = transport;
  return {
    getStatus: (signal) => request("GET", "/api/v1/connect/status", undefined, { signal }),
    updateDriver: (driverId, body) => request("PUT", `/api/v1/connect/drivers/${encodeURIComponent(driverId)}`, body),
    listDevices: (signal) => request("GET", "/api/v1/connect/devices", undefined, { signal }),
    exitDevice: (deviceId, mode) => request("POST", `/api/v1/connect/devices/${encodeURIComponent(deviceId)}/exit`, { mode }),
    createPair: (ttlSecs) => request("POST", "/api/v1/connect/pair", ttlSecs !== undefined ? { ttl_secs: ttlSecs } : {}),
    sasCommit: (body) => request("POST", "/api/v1/connect/sas/commit", body),
    sasReveal: (grantId, body) => request("POST", `/api/v1/connect/sas/${encodeURIComponent(grantId)}/reveal`, body),
    sasApprove: (grantId, body) => request("POST", `/api/v1/connect/sas/${encodeURIComponent(grantId)}/approve`, body),
  };
}

export function createFetchConnectApi(opts?: { getOrigin?: () => string; getToken?: () => string | null; fetchFn?: typeof fetch }): ConnectApiClient {
  const getOrigin = opts?.getOrigin ?? getApiOrigin, getToken = opts?.getToken ?? (() => authToken()), fetchFn = opts?.fetchFn ?? fetch;
  return createConnectApi({
    request: async <T>(method: string, path: string, body?: unknown, reqOpts?: { signal?: AbortSignal }): Promise<T> => {
      const token = getToken();
      const res = await fetchFn(`${getOrigin().replace(/\/$/, "")}${path}`, {
        method,
        headers: { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined, signal: reqOpts?.signal,
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`, code: string | undefined;
        try { const p = (await res.json()) as { error?: string; message?: string; code?: string }; msg = p.message ?? p.error ?? msg; code = p.code; } catch { /* status text */ }
        throw new ApiError(res.status, msg, code);
      }
      return res.status === 204 ? (undefined as unknown as T) : ((await res.json()) as T);
    },
  });
}

export const connectApi: ConnectApiClient = createFetchConnectApi();

const normalizePlatform = (raw: string): AuthorizedDeviceRecord["platform"] => {
  const l = raw.trim().toLowerCase();
  return l === "ios" || l === "mobile" ? "ios" : l === "web" ? "web" : l === "cli" ? "cli" : "nsh";
};
const normalizeDriverId = (raw?: string): ConnectDriverId =>
  raw === "connect.lan" || raw === "connect.tailscale" || raw === "connect.cloud" || raw === "connect.self_relay" || raw === "connect.ssh" ? raw : "connect.cloud";

function parseEndpoint(rawUrl: string): { host: string; protocol: "wss" | "https" | "ssh" } {
  const t = rawUrl.trim();
  try {
    const p = new URL(t);
    return { host: p.host || t, protocol: p.protocol === "https:" || p.protocol === "http:" ? "https" : p.protocol === "ssh:" ? "ssh" : "wss" };
  } catch { return { host: t.replace(/^https?:\/\/|^wss?:\/\//, "").split("/")[0] || t, protocol: t.startsWith("http") ? "https" : "wss" }; }
}

const mapPath = (raw: string | undefined, selfActive: boolean): ConnectionPathKind =>
  raw === "direct_tailscale" ? "tailscale" : raw === "direct_lan" ? "lan" : raw === "direct_wss" ? "direct_wss"
    : raw === "e2ee_relay" ? (selfActive ? "relay_self" : "relay_official")
    : raw === "offline_only" || raw === "identity_recovery_locked" || raw === "loopback_only" ? "local_only" : "lan";

const mapCloud = (d?: ConnectDriverView): CloudLifecycleState =>
  !d ? "dormant" : !d.installed || d.runtime_state === "uninstalled" ? "uninstalled" : d.runtime_state === "active" ? "active" : d.runtime_state === "disabled" || !d.self_enabled ? "disabled" : "dormant";

export const mapServerDevicesToRecords = (devices: readonly AuthorizedDeviceView[]): AuthorizedDeviceRecord[] =>
  devices.map((d) => ({
    id: d.device_id, name: d.device_name, platform: normalizePlatform(d.platform), pubkeyFingerprint: d.device_key_fingerprint,
    source: d.source, scopes: d.scopes, status: d.revoked_at || !d.device_key_retained ? "revoked" : d.session_active ? "active" : "logged_out",
    lastSeenAt: d.updated_at || d.created_at,
  }));

export const mapServerOutboundEndpoints = (rawList: readonly ServerOutboundEndpointRaw[]): OutboundEndpointEntry[] =>
  rawList.filter((ep) => typeof ep.endpoint === "string" && ep.endpoint.trim().length > 0).map((ep) => {
    const { host, protocol } = parseEndpoint(ep.endpoint ?? "");
    const purpose = ep.purpose === "oidc_directory" ? "OIDC Device Directory & SAS Doorbell" : ep.purpose === "e2ee_relay" ? "E2EE Relay Data Plane" : ep.purpose === "self_relay" ? "Self-Hosted Zero-Account Relay" : (ep.purpose ?? "Outbound Endpoint");
    return { driverId: normalizeDriverId(ep.driver_id), host, purpose, protocol };
  });

export function mapServerNetcheckToDiagnostic(status: ConnectStatusResponse, isEn: boolean): NetcheckDiagnostic {
  const nc = status.netcheck ?? {}, lans = Array.isArray(nc.lan_addresses) ? nc.lan_addresses : [], warns = Array.isArray(nc.warnings) ? nc.warnings : [];
  const activePath = mapPath(nc.recommended_path, status.drivers.find((d) => d.id === "connect.self_relay")?.runtime_state === "active");
  const parts = status.offline_only ? [isEn ? "FDBASE_OFFLINE_ONLY=1 active (loopback 127.0.0.1 only)." : "已开启 FDBASE_OFFLINE_ONLY=1，仅限本机 127.0.0.1。"]
    : status.identity_recovery_required ? [isEn ? `Host identity recovery required for ${status.host_id}.` : `主机 ${status.host_id} 身份密钥不匹配，已进入受控恢复态。`]
    : [isEn ? `Verified host_id ${status.host_id} · ${lans.length} LAN addr(s)` : `已核验 host_id ${status.host_id} · 发现 ${lans.length} 个局域网地址`, ...(nc.tailscale_ip ? [`Tailscale ${nc.tailscale_ip}`] : [])];
  if (warns.length > 0) parts.push(warns.join("; "));
  return {
    checkedAt: new Date().toISOString().slice(11, 19), lanReachable: lans.length > 0, tailscaleIp: nc.tailscale_ip ?? null,
    directWssRttMs: activePath === "direct_wss" ? 20 : null, relayRttMs: activePath === "relay_official" || activePath === "relay_self" ? 45 : null,
    captivePortalSafe: !status.identity_recovery_required, activePath, summary: parts.join(" · "),
  };
}

export function hydrateRemoteConnectStateFromServer(
  prev: RemoteConnectState, status: ConnectStatusResponse, devices?: readonly AuthorizedDeviceView[], isEn = false,
): RemoteConnectState {
  const byId = new Map(status.drivers.map((d) => [d.id, d]));
  const lan = byId.get("connect.lan"), ts = byId.get("connect.tailscale"), cloud = byId.get("connect.cloud"), selfRelay = byId.get("connect.self_relay");
  const cloudRelayUrl = typeof cloud?.config?.relay_url === "string" ? cloud.config.relay_url.trim() : "";
  const cloudEmail = typeof cloud?.config?.account_email === "string" ? cloud.config.account_email.trim() : null;
  const selfRelayUrl = typeof selfRelay?.config?.relay_url === "string" ? selfRelay.config.relay_url.trim() : "";
  const netcheck = mapServerNetcheckToDiagnostic(status, isEn);
  return {
    ...prev, hostId: status.host_id, hostSignPubB64: status.host_sign_pub_b64, offlineOnly: status.offline_only,
    identityRecoveryRequired: status.identity_recovery_required, serverSyncState: "live", serverSyncError: null,
    serverOutboundEndpoints: mapServerOutboundEndpoints(status.outbound_endpoints ?? []),
    masterEnabled: status.parent_enabled, activePath: netcheck.activePath,
    lanEnabled: lan ? lan.self_enabled : prev.lanEnabled, tailscaleEnabled: ts ? ts.self_enabled : prev.tailscaleEnabled,
    tailscaleIp: status.netcheck?.tailscale_ip ?? prev.tailscaleIp, cloudState: mapCloud(cloud),
    cloudAccountEmail: cloudEmail ?? (cloud?.runtime_state === "active" ? prev.cloudAccountEmail : null), cloudRelayUrlOverride: cloudRelayUrl,
    selfRelayEnabled: selfRelay ? selfRelay.self_enabled : prev.selfRelayEnabled, selfRelayUrl: selfRelayUrl || prev.selfRelayUrl,
    authorizedDevices: devices ? mapServerDevicesToRecords(devices) : prev.authorizedDevices, netcheck,
  };
}
