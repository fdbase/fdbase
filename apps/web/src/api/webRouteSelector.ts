/** ADR-0009 §3.1 2-tier HTTPS Web route selector (`Direct WSS > Relay`; loopback allowed on localhost). */

export type WebRouteKind = 'loopback' | 'lan' | 'tailscale' | 'direct_wss' | 'relay';

export interface WebRouteCandidate {
  id: string;
  kind: WebRouteKind;
  url: string;
  label?: string;
  rttMs?: number;
  trustedCa?: boolean;
}

export interface WebPageOrigin {
  protocol: string;
  hostname: string;
}

export type WebRouteSkipReason =
  | 'invalid-url'
  | 'mixed-content-lan-blocked'
  | 'untrusted-direct-wss'
  | 'insecure-remote-ws-blocked'
  | 'private-network-blocked-on-https';

export interface SkippedWebRoute {
  candidate: WebRouteCandidate;
  reason: WebRouteSkipReason;
}

export interface WebRouteDecision {
  policy: 'https-two-tier' | 'loopback-local';
  selected: WebRouteCandidate | null;
  eligible: WebRouteCandidate[];
  skipped: SkippedWebRoute[];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  const n = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(n) || n.endsWith('.localhost');
}

const isSecureScheme = (p: string) => p === 'wss:' || p === 'https:';
const isPlainScheme = (p: string) => p === 'ws:' || p === 'http:';

function tierRank(kind: WebRouteKind, isLoopbackPage: boolean): number {
  if (isLoopbackPage && kind === 'loopback') return 0;
  if (kind === 'direct_wss' || kind === 'tailscale') return 1;
  return kind === 'relay' ? 2 : 3;
}

export class WebRouteSelector {
  constructor(private readonly pageOrigin?: WebPageOrigin) {}

  select(candidates: readonly WebRouteCandidate[], overrideOrigin?: WebPageOrigin): WebRouteDecision {
    const origin = overrideOrigin ?? this.pageOrigin ?? (
      typeof window !== 'undefined' && window.location
        ? { protocol: window.location.protocol, hostname: window.location.hostname }
        : { protocol: 'https:', hostname: 'app.fdbase.com' }
    );
    const isHttps = origin.protocol.toLowerCase() === 'https:';
    const isLoopbackPage = !isHttps && isLoopbackHostname(origin.hostname);
    const eligible: WebRouteCandidate[] = [];
    const skipped: SkippedWebRoute[] = [];

    for (const candidate of candidates) {
      let parsed: URL;
      try { parsed = new URL(candidate.url); } catch {
        skipped.push({ candidate, reason: 'invalid-url' });
        continue;
      }
      if (!isSecureScheme(parsed.protocol) && !isPlainScheme(parsed.protocol)) {
        skipped.push({ candidate, reason: 'invalid-url' });
        continue;
      }
      const targetLoopback = isLoopbackHostname(parsed.hostname);
      const targetSecure = isSecureScheme(parsed.protocol);

      if (isHttps) {
        if (candidate.kind === 'lan' || !targetSecure) {
          skipped.push({ candidate, reason: 'mixed-content-lan-blocked' });
          continue;
        }
        if (candidate.kind === 'loopback' || targetLoopback) {
          skipped.push({ candidate, reason: 'private-network-blocked-on-https' });
          continue;
        }
      } else if (targetLoopback) {
        eligible.push(candidate.kind === 'loopback' ? candidate : { ...candidate, kind: 'loopback' });
        continue;
      } else if (!targetSecure) {
        skipped.push({ candidate, reason: candidate.kind === 'lan' ? 'mixed-content-lan-blocked' : 'insecure-remote-ws-blocked' });
        continue;
      }

      if ((candidate.kind === 'direct_wss' || candidate.kind === 'tailscale') && candidate.trustedCa === false) {
        skipped.push({ candidate, reason: 'untrusted-direct-wss' });
        continue;
      }
      eligible.push(candidate);
    }

    eligible.sort((a, b) => {
      const diff = tierRank(a.kind, isLoopbackPage) - tierRank(b.kind, isLoopbackPage);
      if (diff !== 0) return diff;
      const ra = typeof a.rttMs === 'number' && Number.isFinite(a.rttMs) ? a.rttMs : Number.MAX_SAFE_INTEGER;
      const rb = typeof b.rttMs === 'number' && Number.isFinite(b.rttMs) ? b.rttMs : Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });

    return { policy: isLoopbackPage ? 'loopback-local' : 'https-two-tier', selected: eligible[0] ?? null, eligible, skipped };
  }
}

export function selectWebRoutes(candidates: readonly WebRouteCandidate[], pageOrigin?: WebPageOrigin): WebRouteDecision {
  return new WebRouteSelector(pageOrigin).select(candidates);
}

export function formatWebRouteBadge(candidate: WebRouteCandidate | null): string {
  if (!candidate) return '离线';
  const labels: Record<WebRouteKind, string> = {
    loopback: '直连 · 本机回环',
    tailscale: '直连 · Tailscale',
    direct_wss: '直连 · Direct WSS',
    relay: 'E2EE 中继',
    lan: '直连 · LAN',
  };
  return labels[candidate.kind];
}
