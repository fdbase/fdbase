/**
 * ADR-0009 Remote Connect (`/api/v1/connect/*`) typed API client & `fdb://pair?v=2` parser.
 */
import { apiFetch } from './client';
import { base64UrlToBytes, hexToBytes, sha256Hex } from './remoteCrypto';

export type DeviceScope = 'read' | 'chat' | 'approve' | 'admin.pairing';
export type ConnectDriverRuntimeState = 'active' | 'dormant' | 'disabled' | 'uninstalled' | 'offline_locked' | 'recovery_locked';
export type ConnectRouteKind = 'tailscale' | 'lan' | 'direct_wss' | 'relay';
export type DeviceExitMode = 'daily_logout' | 'full_revoke';

export interface AdvertisedRouteView { driver_id: string; kind: ConnectRouteKind; url: string; priority: number; direct: boolean; }
export interface ConnectDriverView {
  id: string; parent_id: string | null; uninstallable: boolean; installed: boolean;
  self_enabled: boolean; effective_enabled: boolean; dormant: boolean;
  runtime_state: ConnectDriverRuntimeState; config: Record<string, unknown>; advertised_routes: AdvertisedRouteView[];
}
export interface OutboundEndpointView { driver_id?: string; url?: string; host?: string; purpose?: string; }
export interface ConnectStatusResponse {
  host_id: string; host_sign_pub_b64: string; identity_recovery_required: boolean;
  offline_only: boolean; dormant: boolean; parent_enabled: boolean;
  drivers: ConnectDriverView[]; outbound_endpoints: Array<OutboundEndpointView | string>; netcheck: Record<string, unknown>;
}
export interface UpdateConnectDriverRequest { enabled?: boolean; uninstall?: boolean; config?: Record<string, unknown>; }
export interface AuthorizedDeviceView {
  device_id: string; org_id: string; owner_user_id: string; device_name: string; platform: string;
  device_pubkey: string; device_key_fingerprint: string; source: string; grant_id: string | null;
  scopes: DeviceScope[]; lease_until: string | null; session_active: boolean; device_key_retained: boolean;
  revoked_at: string | null; created_at: string; updated_at: string;
}
export interface AuthorizedDeviceListResponse { devices: AuthorizedDeviceView[]; }
export interface DeviceExitResponse {
  device_id: string; mode: DeviceExitMode; session_cleared: boolean;
  device_key_retained: boolean; sse_disconnected: boolean; requires_re_pair: boolean;
}
export interface ConnectPairResponse { pair_id: string; uri: string; short_code: string; urls: string[]; expires_at: string; }

export interface ParsedFdbPairUriV2 {
  version: 2; hostId: string; hostSigningKey: string; hostStaticX25519Key?: string;
  code: string; directUrls: string[]; relayUrl: string | null; relayHostDisplay: string | null;
}

export const getConnectStatus = (): Promise<ConnectStatusResponse> => apiFetch('/api/v1/connect/status');
export const updateConnectDriver = (id: string, req: UpdateConnectDriverRequest): Promise<ConnectDriverView> =>
  apiFetch(`/api/v1/connect/drivers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(req) });
export const listConnectDevices = (): Promise<AuthorizedDeviceListResponse> => apiFetch('/api/v1/connect/devices');
export const exitConnectDevice = (id: string, mode: DeviceExitMode): Promise<DeviceExitResponse> =>
  apiFetch(`/api/v1/connect/devices/${encodeURIComponent(id)}/exit`, { method: 'POST', body: JSON.stringify({ mode }) });
export const createConnectPair = (ttlSecs?: number): Promise<ConnectPairResponse> =>
  apiFetch('/api/v1/connect/pair', { method: 'POST', body: JSON.stringify(ttlSecs ? { ttl_secs: ttlSecs } : {}) });
export const approveSasPairing = (
  grantId: string,
  sasCode: string,
  expectedDevicePubkeyB64: string,
): Promise<{ grant_id?: string; device_id?: string; device_key_fingerprint?: string; state?: string }> =>
  apiFetch(`/api/v1/connect/sas/${encodeURIComponent(grantId)}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      sas_code: sasCode.trim(),
      expected_device_pubkey_b64: expectedDevicePubkeyB64.trim(),
    }),
  });

export function decodeKey32(raw: string): Uint8Array | null {
  const t = raw.trim();
  if (!t || t.length > 128) return null;
  if (/^[0-9a-fA-F]{64}$/.test(t)) return hexToBytes(t);
  try { const b = base64UrlToBytes(t); return b.byteLength === 32 ? b : null; } catch { return null; }
}

/** Matches `PairCodeURIValidator+V2.swift` short fingerprint (`XXXX-XXXX-XXXX-XXXX`). */
export async function computeHostShortFingerprint(hostId: string, hostSigningKey?: string | null): Promise<string> {
  const idBytes = new TextEncoder().encode(hostId.trim());
  const skBytes = hostSigningKey ? decodeKey32(hostSigningKey) : null;
  let mat = idBytes;
  if (skBytes) {
    mat = new Uint8Array(idBytes.byteLength + 1 + skBytes.byteLength);
    mat.set(idBytes, 0); mat[idBytes.byteLength] = 0x00; mat.set(skBytes, idBytes.byteLength + 1);
  }
  const h = (await sha256Hex(mat)).toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
}

/** Strictly parses `fdb://pair?v=2` without initiating any network call (anti-ClawJacked). */
export function parseFdbPairUriV2(raw: string): { ok: true; parsed: ParsedFdbPairUriV2 } | { ok: false; error: string } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { ok: false, error: '配对链接格式无效，请粘贴完整的 fdb://pair?v=2 链接。' }; }
  if (u.protocol !== 'fdb:' || u.hostname !== 'pair') return { ok: false, error: '仅支持 fdb://pair 协议链接。' };
  if (u.searchParams.get('v') !== '2') return { ok: false, error: '仅支持 v=2 端到端加密配对链接（已拒绝旧版不安全协议）。' };
  const hostId = u.searchParams.get('id')?.trim() ?? '';
  if (!/^[A-Za-z0-9._:-]{4,128}$/.test(hostId) || hostId.includes('..')) return { ok: false, error: '配对链接缺少有效的宿主标识（id）。' };
  const sk = u.searchParams.get('sk')?.trim() ?? '';
  if (!decodeKey32(sk)) return { ok: false, error: '配对链接缺少有效的 32 字节 Ed25519 宿主公钥（sk）。' };
  const code = u.searchParams.get('code')?.trim() ?? '';
  if (code.length < 4 || code.length > 128) return { ok: false, error: '配对链接缺少一次性配对码（code）。' };

  const directUrls = Array.from(new Set([
    ...(u.searchParams.get('urls') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ...(u.searchParams.get('origin')?.trim() ? [u.searchParams.get('origin')!.trim()] : []),
  ]));
  const relayRaw = u.searchParams.get('relay')?.trim() ?? '';
  let relayUrl: string | null = null;
  let relayHostDisplay: string | null = null;
  if (relayRaw) {
    try {
      const r = new URL(relayRaw);
      if (r.protocol !== 'wss:' && r.protocol !== 'https:') return { ok: false, error: '中继地址必须使用加密的 wss:// 或 https:// 协议。' };
      relayUrl = r.toString(); relayHostDisplay = r.host;
    } catch { return { ok: false, error: '配对链接中的中继地址（relay）格式无效。' }; }
  }
  if (directUrls.length === 0 && !relayUrl) return { ok: false, error: '配对链接未包含可用的直连或中继地址。' };
  return {
    ok: true,
    parsed: {
      version: 2, hostId, hostSigningKey: sk, hostStaticX25519Key: u.searchParams.get('xk')?.trim() || undefined,
      code, directUrls, relayUrl, relayHostDisplay,
    },
  };
}

export function isStaticRemoteShellOrigin(loc?: Pick<Location, 'hostname' | 'search'>): boolean {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : undefined);
  if (!target) return false;
  if (target.hostname.toLowerCase() === 'app.fdbase.com') return true;
  const params = new URLSearchParams(target.search);
  return params.get('remote') === '1' || params.has('pair');
}
