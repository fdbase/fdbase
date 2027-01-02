import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CloudflareTunnelBridge,
  DRIVER_ID,
  normalizeE2eeSocketTarget,
  parseTunnelOrigin,
  startStdioRpcLoop,
  validatePublicWssRoute,
} from './bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.resolve(__dirname, '..', 'fdbase-extension.json');

test('fdbase-extension.json satisfies ManifestV2 and ADR-0009 G3 ConnectTransport constitution', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

  assert.equal(manifest.schema_version, 'fdbase.ext/v2');
  assert.match(manifest.id, /^[a-z0-9][a-z0-9._-]{1,127}$/);
  assert.match(manifest.slug, /^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.license, 'Apache-2.0');
  assert.equal(manifest.parent_plugin, 'core.connect');
  assert.equal(manifest.grade, 'G3');
  assert.equal(manifest.driver, 'sidecar');
  assert.ok(manifest.capability_slots.includes('connect_transport'));
  assert.equal(manifest.runtime.tier, 'sidecar');
  assert.equal(manifest.runtime.transport, 'unix_socket');
  assert.ok(['admin', 'owner'].includes(manifest.permissions.required_role));
  assert.equal(manifest.permissions.network, 'allowlist');
  assert.ok(Array.isArray(manifest.permissions.egress_domains) && manifest.permissions.egress_domains.length > 0);

  for (const domain of manifest.permissions.egress_domains) {
    assert.notEqual(domain, '*');
    assert.notEqual(domain, '*.*');
    assert.ok(!domain.includes('://'), `bare domain required: ${domain}`);
    assert.ok(!/localhost|\.local$|\.internal$|127\.|10\.|169\.254\.|192\.168\./i.test(domain));
  }

  assert.ok(manifest.resources.cpu_millis <= 64_000);
  assert.ok(manifest.resources.memory_mib <= 65_536);
  assert.ok(manifest.resources.max_pids <= 4_096);
  assert.ok(manifest.resources.idle_timeout_sec <= 86_400);
});

test('parseTunnelOrigin extracts trycloudflare and custom wss origins', () => {
  const sampleBanner =
    '2027-01-02T05:00:00Z INF |  https://maple-river-42.trycloudflare.com  |';
  assert.equal(parseTunnelOrigin(sampleBanner), 'https://maple-river-42.trycloudflare.com');
  assert.equal(
    parseTunnelOrigin('registered edge route wss://connect.example.com/e2ee'),
    'wss://connect.example.com/e2ee',
  );
  assert.equal(parseTunnelOrigin('INF Registered tunnel connection connIndex=0'), null);
});

test('normalizeE2eeSocketTarget permits only local loopback or UDS sockets', () => {
  assert.equal(normalizeE2eeSocketTarget('127.0.0.1:49152'), 'http://127.0.0.1:49152');
  assert.equal(normalizeE2eeSocketTarget('http://127.0.0.1:49152'), 'http://127.0.0.1:49152');
  assert.equal(normalizeE2eeSocketTarget('unix:///run/fdbase/e2ee.sock'), 'unix:///run/fdbase/e2ee.sock');

  for (const bad of ['', 'https://evil.example.com:443', '10.0.0.5:8080', 'unix:///run/../etc/passwd']) {
    assert.throws(() => normalizeE2eeSocketTarget(bad));
  }
});

test('validatePublicWssRoute enforces strict allowlist and blocks SSRF targets', () => {
  const allow = ['*.trycloudflare.com', 'tunnel.example.com'];
  const quick = validatePublicWssRoute('https://oak-wind-7.trycloudflare.com', allow);
  assert.deepEqual(quick, {
    driver_id: DRIVER_ID,
    kind: 'direct_wss',
    url: 'wss://oak-wind-7.trycloudflare.com/e2ee',
    priority: 30,
    direct: true,
  });

  const custom = validatePublicWssRoute('wss://tunnel.example.com/custom', allow);
  assert.equal(custom.url, 'wss://tunnel.example.com/custom');

  const blocked = [
    'ws://oak-wind-7.trycloudflare.com/e2ee',
    'wss://127.0.0.1:8080/e2ee',
    'wss://169.254.169.254/latest/meta-data',
    'wss://10.0.0.1/e2ee',
    'wss://[::1]/e2ee',
    'wss://localhost/e2ee',
    'wss://node.tail1234.ts.net/e2ee',
    'wss://evil.attacker.com/e2ee',
  ];
  for (const bad of blocked) {
    assert.throws(() => validatePublicWssRoute(bad, allow), `expected ${bad} to be rejected`);
  }
});

test('dry-run lifecycle emits watch_routes updates and respects offline_only', async () => {
  const events = [];
  const bridge = new CloudflareTunnelBridge({
    emitNotification: (method, params) => events.push({ method, params }),
  });

  const started = await bridge.start({
    host_id: 'host_test',
    e2ee_socket_addr: '127.0.0.1:49152',
    allowed_egress_domains: ['*.trycloudflare.com'],
    dry_run: true,
    mock_origin: 'https://pine-creek-9.trycloudflare.com',
  });
  assert.equal(started.state, 'active');
  assert.equal(bridge.advertiseRoutes().length, 1);
  assert.equal(bridge.advertiseRoutes()[0].url, 'wss://pine-creek-9.trycloudflare.com/e2ee');
  assert.equal(events.length, 1);
  assert.equal(events[0].method, 'connect.watch_routes');

  const offline = await bridge.start({
    host_id: 'host_test',
    e2ee_socket_addr: '127.0.0.1:49152',
    offline_only: true,
  });
  assert.equal(offline.state, 'offline_locked');
  assert.deepEqual(bridge.advertiseRoutes(), []);
  assert.equal(events.at(-1).params.routes.length, 0);
});

test('spawns mock cloudflared child, parses stderr URL, and kills child cleanly on parent EOF', async () => {
  let spawnedChild = null;
  const mockSpawn = (_bin, args, opts) => {
    assert.ok(args.includes('--url'));
    assert.ok(args.includes('http://127.0.0.1:51234'));
    const script = [
      'console.error("INF |  https://cedar-ridge-88.trycloudflare.com  |");',
      'process.on("SIGTERM", () => process.exit(0));',
      'setInterval(() => {}, 10_000);',
    ].join(' ');
    spawnedChild = spawn(process.execPath, ['-e', script], opts);
    return spawnedChild;
  };

  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  output.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });

  let shutdownReason = null;
  const shutdownDone = new Promise((resolve) => {
    startStdioRpcLoop({
      input,
      output,
      bridgeOptions: { spawnProcess: mockSpawn, killGraceMs: 1000 },
      onShutdown: (reason) => {
        shutdownReason = reason;
        resolve();
      },
    });
  });

  const waitForFrame = (predicate) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('timed out waiting for RPC frame')), 5000);
      const poll = () => {
        const found = frames.find(predicate);
        if (found) {
          clearTimeout(deadline);
          resolve(found);
          return;
        }
        setImmediate(poll);
      };
      poll();
    });

  // Numeric JSON-RPC id
  input.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'connect.start',
      params: {
        host_id: 'host_1',
        e2ee_socket_addr: '127.0.0.1:51234',
        allowed_egress_domains: ['*.trycloudflare.com'],
      },
    })}\n`,
  );

  const startResp = await waitForFrame((f) => f.id === 1);
  assert.equal(startResp.result.state, 'active');
  assert.equal(startResp.result.routes[0].url, 'wss://cedar-ridge-88.trycloudflare.com/e2ee');
  assert.ok(frames.some((f) => f.method === 'connect.watch_routes' && f.params.routes.length === 1));

  // String JSON-RPC id round-trip
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'req-routes', method: 'connect.advertise_routes' })}\n`);
  const routesResp = await waitForFrame((f) => f.id === 'req-routes');
  assert.equal(routesResp.result.routes[0].driver_id, DRIVER_ID);

  // Close parent stdin (EOF) -> child must terminate cleanly with zero orphan
  input.end();
  await shutdownDone;
  assert.equal(shutdownReason, 'parent_eof');
  assert.ok(spawnedChild !== null);
  assert.ok(spawnedChild.exitCode !== null || spawnedChild.signalCode !== null);
});
