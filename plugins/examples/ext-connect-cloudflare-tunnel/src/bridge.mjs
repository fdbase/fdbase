#!/usr/bin/env node
/**
 * Apache-2.0 reference `ConnectTransport` Sidecar bridge for Cloudflare Tunnel (ADR-0009 §4).
 * Zero external dependencies — pure Node.js standard library ESM.
 *
 * Security invariants:
 * - Receives ONLY L1's ciphertext E2EE socket (`e2ee_socket_addr`), never plaintext `:8080`.
 * - Enforces `offline_only` (zero outbound spawns) and strict public `wss://` allowlist validation.
 * - Cleans up child `cloudflared` process on `connect.stop`, parent stdin EOF, SIGTERM, or SIGINT.
 */

import { spawn } from 'node:child_process';
import net from 'node:net';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const DRIVER_ID = 'ext.connect.cloudflare-tunnel';
const DEFAULT_ROUTE_PATH = '/e2ee';
const DEFAULT_PRIORITY = 30;
const TRY_CLOUDFLARE_RE = /https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)\b/i;
const CUSTOM_WSS_RE = /\bwss:\/\/([a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s"'<>]*)?)/i;
const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.ts.net'];

function isPrivateOrNonPublicIp(rawHost) {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  const ver = net.isIP(host);
  if (ver === 4) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (ver === 6) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:') ||
      host.startsWith('64:ff9b:')
    );
  }
  return false;
}

function matchesEgressAllowlist(host, allowlist) {
  return allowlist.some((raw) => {
    const pattern = String(raw).trim().toLowerCase();
    if (!pattern) return false;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      return host.length > suffix.length + 1 && host.endsWith(`.${suffix}`);
    }
    return host === pattern;
  });
}

/**
 * Validates that an L1-injected `e2ee_socket_addr` points strictly to a local loopback or UDS socket.
 * Returns normalized `cloudflared --url` target string.
 */
export function normalizeE2eeSocketTarget(addr) {
  if (typeof addr !== 'string' || !addr.trim()) {
    throw new Error('missing e2ee_socket_addr from L1 core.connect');
  }
  const trimmed = addr.trim();
  if (trimmed.startsWith('unix://') || trimmed.startsWith('unix:')) {
    const sockPath = trimmed.replace(/^unix:(\/\/)?/, '');
    if (!sockPath.startsWith('/') || sockPath.includes('..') || /\s/.test(sockPath)) {
      throw new Error(`invalid unix e2ee_socket_addr: ${trimmed}`);
    }
    return `unix://${sockPath}`;
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`invalid e2ee_socket_addr: ${trimmed}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) || !parsed.port) {
    throw new Error(`e2ee_socket_addr must be loopback with explicit port: ${trimmed}`);
  }
  return `http://${parsed.hostname}:${parsed.port}`;
}

/** Extracts a `https://*.trycloudflare.com` or custom `wss://` origin from a log line. */
export function parseTunnelOrigin(line) {
  if (typeof line !== 'string' || !line) return null;
  const quick = TRY_CLOUDFLARE_RE.exec(line);
  if (quick) return `https://${quick[1].toLowerCase()}`;
  const wss = CUSTOM_WSS_RE.exec(line);
  if (wss) return `wss://${wss[1]}`;
  return null;
}

/** Converts a tunnel origin (`https://` or `wss://`) into an `AdvertisedRouteView` and enforces anti-SSRF rules. */
export function validatePublicWssRoute(origin, allowedEgressDomains, driverId = DRIVER_ID) {
  if (typeof origin !== 'string' || !origin.trim()) {
    throw new Error('empty tunnel origin');
  }
  const normalizedInput = origin.trim().replace(/^https:\/\//i, 'wss://');
  let url;
  try {
    url = new URL(normalizedInput);
  } catch {
    throw new Error(`invalid tunnel url: ${origin}`);
  }
  if (url.protocol !== 'wss:') {
    throw new Error(`third-party connect_transport must emit wss:// routes (got ${url.protocol})`);
  }
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    PRIVATE_HOST_SUFFIXES.some((s) => host.endsWith(s)) ||
    isPrivateOrNonPublicIp(host)
  ) {
    throw new Error(`SSRF blocked: private or internal host "${host}" rejected`);
  }
  if (!Array.isArray(allowedEgressDomains) || !matchesEgressAllowlist(host, allowedEgressDomains)) {
    throw new Error(`host "${host}" is not permitted by manifest egress_domains allowlist`);
  }
  if (!url.pathname || url.pathname === '/') {
    url.pathname = DEFAULT_ROUTE_PATH;
  }
  return {
    driver_id: driverId,
    kind: 'direct_wss',
    url: url.toString(),
    priority: DEFAULT_PRIORITY,
    direct: true,
  };
}

export class CloudflareTunnelBridge {
  constructor({
    driverId = DRIVER_ID,
    emitNotification = () => {},
    spawnProcess = spawn,
    cloudflaredBin = process.env.CLOUDFLARED_BIN || 'cloudflared',
    killGraceMs = 1500,
  } = {}) {
    this.driverId = driverId;
    this.emitNotification = emitNotification;
    this.spawnProcess = spawnProcess;
    this.cloudflaredBin = cloudflaredBin;
    this.killGraceMs = killGraceMs;
    this.state = 'dormant';
    this.detail = null;
    this.routes = [];
    this.child = null;
    this.allowedEgressDomains = ['*.trycloudflare.com'];
    this.pendingCancel = null;
  }

  advertiseRoutes() {
    return this.routes.map((r) => ({ ...r }));
  }

  status() {
    return {
      driver_id: this.driverId,
      state: this.state,
      detail: this.detail,
      pid: this.child?.pid ?? null,
      routes: this.advertiseRoutes(),
    };
  }

  #publishRoutes(nextRoutes) {
    const prevKey = JSON.stringify(this.routes);
    const nextKey = JSON.stringify(nextRoutes);
    this.routes = nextRoutes;
    if (prevKey !== nextKey) {
      this.emitNotification('connect.watch_routes', {
        driver_id: this.driverId,
        routes: this.advertiseRoutes(),
      });
    }
  }

  async start(params = {}) {
    if (params.offline_only) {
      await this.stop('offline_locked');
      this.state = 'offline_locked';
      this.detail = 'FDBASE_OFFLINE_ONLY=1 active; tunnel startup blocked';
      return this.status();
    }

    const target = normalizeE2eeSocketTarget(params.e2ee_socket_addr);
    const allowlist =
      Array.isArray(params.allowed_egress_domains) && params.allowed_egress_domains.length > 0
        ? params.allowed_egress_domains
        : this.allowedEgressDomains;
    this.allowedEgressDomains = allowlist;

    await this.stop('restarting');

    if (params.dry_run) {
      const origin =
        params.mock_origin ||
        (params.custom_hostname
          ? `wss://${params.custom_hostname}${DEFAULT_ROUTE_PATH}`
          : 'https://dry-run-example.trycloudflare.com');
      const route = validatePublicWssRoute(origin, allowlist, this.driverId);
      this.state = 'active';
      this.detail = `dry-run forwarding ${target}`;
      this.#publishRoutes([route]);
      return this.status();
    }

    const args = params.tunnel_token
      ? ['tunnel', '--no-autoupdate', 'run', '--url', target, '--token', params.tunnel_token]
      : ['tunnel', '--no-autoupdate', '--url', target];

    const child = this.spawnProcess(this.cloudflaredBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    this.child = child;
    this.state = 'dormant';
    this.detail = `starting ${this.cloudflaredBin} for ${target}`;

    const handleOrigin = (origin) => {
      try {
        const route = validatePublicWssRoute(origin, allowlist, this.driverId);
        this.state = 'active';
        this.detail = `forwarding ${target} -> ${route.url}`;
        this.#publishRoutes([route]);
        return route;
      } catch (err) {
        this.detail = `rejected tunnel origin: ${err.message}`;
        return null;
      }
    };

    if (params.custom_hostname) {
      handleOrigin(`wss://${params.custom_hostname}${DEFAULT_ROUTE_PATH}`);
    }

    const discovered = new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        this.pendingCancel = null;
        fn(val);
      };
      this.pendingCancel = (reason) => done(reject, new Error(reason || 'cancelled'));

      const onLine = (line) => {
        const origin = parseTunnelOrigin(line);
        if (!origin) return;
        const route = handleOrigin(origin);
        if (route) done(resolve, route);
      };

      for (const stream of [child.stderr, child.stdout]) {
        if (!stream) continue;
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        rl.on('line', onLine);
      }

      child.once('error', (err) => {
        this.child = null;
        this.state = 'disabled';
        this.detail = `spawn error: ${err.message}`;
        this.#publishRoutes([]);
        done(reject, err);
      });

      child.once('exit', (code, signal) => {
        if (this.child === child) this.child = null;
        if (this.state !== 'offline_locked') {
          this.state = 'disabled';
          this.detail = `cloudflared exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
        }
        this.#publishRoutes([]);
        done(reject, new Error(this.detail));
      });

      if (params.custom_hostname && this.routes.length > 0) {
        done(resolve, this.routes[0]);
      }
    });

    const timeoutMs = Number(params.startup_timeout_ms ?? 15_000);
    const timer = setTimeout(() => {
      if (this.pendingCancel) this.pendingCancel(`startup timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timer.unref?.();

    try {
      await discovered;
    } finally {
      clearTimeout(timer);
    }
    return this.status();
  }

  cancelPending(reason) {
    if (this.pendingCancel) {
      this.pendingCancel(reason || 'rpc.cancel');
      return true;
    }
    return false;
  }

  async stop(reason = 'stopped') {
    this.cancelPending(reason);
    const proc = this.child;
    this.child = null;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
          resolve();
        }, this.killGraceMs);
        force.unref?.();
        proc.once('exit', () => {
          clearTimeout(force);
          resolve();
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(force);
          resolve();
        }
      });
    }
    if (reason !== 'restarting' && reason !== 'offline_locked') {
      this.state = 'disabled';
      this.detail = reason;
    }
    this.#publishRoutes([]);
    return { stopped: true, driver_id: this.driverId };
  }

  async handleRpcFrame(frame) {
    if (!frame || frame.jsonrpc !== '2.0' || typeof frame.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: frame?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }
    const id = frame.id;
    const isNotification = id === undefined;
    try {
      let result;
      switch (frame.method) {
        case 'connect.start':
          result = await this.start(frame.params ?? {});
          break;
        case 'connect.stop':
          result = await this.stop(frame.params?.reason ?? 'stopped');
          break;
        case 'connect.advertise_routes':
          result = { routes: this.advertiseRoutes() };
          break;
        case 'connect.status':
          result = this.status();
          break;
        case 'rpc.cancel':
          result = { cancelled: this.cancelPending(frame.params?.reason) };
          break;
        default:
          if (isNotification) return null;
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${frame.method}` },
          };
      }
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }
}

export function startStdioRpcLoop({
  input = process.stdin,
  output = process.stdout,
  bridgeOptions = {},
  onShutdown,
} = {}) {
  const writeFrame = (frame) => {
    if (!output.writableEnded && !output.destroyed) {
      output.write(`${JSON.stringify(frame)}\n`);
    }
  };
  const bridge = new CloudflareTunnelBridge({
    ...bridgeOptions,
    emitNotification: (method, params) => writeFrame({ jsonrpc: '2.0', method, params }),
  });

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeFrame({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    const resp = await bridge.handleRpcFrame(parsed);
    if (resp) writeFrame(resp);
  });

  let shuttingDown = false;
  const shutdown = async (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await bridge.stop(reason);
    onShutdown?.(reason);
  };

  rl.once('close', () => {
    void shutdown('parent_eof');
  });

  return { bridge, rl, shutdown };
}

const isEntrypoint =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  const { shutdown } = startStdioRpcLoop({
    onShutdown: () => process.exit(0),
  });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => {
      void shutdown(sig);
    });
  }
}
