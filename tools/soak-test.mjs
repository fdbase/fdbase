#!/usr/bin/env node
/**
 * Mixed SSE + API Endurance Soak Harness for fdbase (T28 Soak Gate).
 *
 * Spawns a real `fdbased serve` binary on an ephemeral loopback port, connects
 * N concurrent SSE clients (default 100) with periodic `?since=<rev>` /
 * `Last-Event-ID` reconnects, and drives M concurrent mixed API read/write
 * workers (KB, Tables, Chat, Approvals) while sampling RSS & open FDs.
 *
 * Zero external dependencies — pure Node 22 ESM.
 *
 * Usage:
 *   node tools/soak-test.mjs \
 *     [--duration-sec 900] \
 *     [--warmup-sec 10] \
 *     [--sample-interval-sec 15] \
 *     [--sse-clients 100] \
 *     [--api-workers 6] \
 *     [--reconnect-interval-sec 20] \
 *     [--max-rss-growth-pct 20] \
 *     [--max-fd-delta 64] \
 *     [--database-url postgres://...] \
 *     [--admin-email ...] [--admin-password ...] \
 *     [--server-bin <path>] \
 *     [--report-out <json-path>]
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(REPO_ROOT, 'server');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'apps', 'web', 'dist');

const LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_DATABASE_URL = 'postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase';
const PANIC_PATTERN = /panicked at|RUST_BACKTRACE|fatal runtime error|SIGSEGV|SIGABRT/i;

export const DEFAULT_OPTIONS = Object.freeze({
  durationSec: 900,
  warmupSec: 10,
  sampleIntervalSec: 15,
  sseClients: 100,
  apiWorkers: 6,
  reconnectIntervalSec: 20,
  maxRssGrowthPct: 20,
  maxFdDelta: 64,
  databaseUrl: DEFAULT_DATABASE_URL,
  adminEmail: null,
  adminPassword: null,
  serverBin: null,
  reportOut: null,
});

function parseNumberFlag(name, raw, { integer = false, min = 0 } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    throw new Error(`Missing value for ${name}`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || (integer && !Number.isInteger(num))) {
    throw new Error(
      `Invalid value for ${name}: "${raw}" (expected ${integer ? 'integer' : 'number'} >= ${min})`,
    );
  }
  return num;
}

/**
 * Parses CLI flags for `tools/soak-test.mjs`.
 *
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseCliArgs(argv, env = process.env) {
  const opts = {
    ...DEFAULT_OPTIONS,
    databaseUrl: env.DATABASE_URL || DEFAULT_DATABASE_URL,
    help: false,
  };
  let warmupExplicit = false;
  let sampleExplicit = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;
    const nextVal = () => {
      if (inlineVal !== undefined) return inlineVal;
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--duration-sec':
        opts.durationSec = parseNumberFlag(flag, nextVal(), { min: 1 });
        break;
      case '--warmup-sec':
        opts.warmupSec = parseNumberFlag(flag, nextVal(), { min: 0 });
        warmupExplicit = true;
        break;
      case '--sample-interval-sec':
        opts.sampleIntervalSec = parseNumberFlag(flag, nextVal(), { min: 1 });
        sampleExplicit = true;
        break;
      case '--sse-clients':
        opts.sseClients = parseNumberFlag(flag, nextVal(), { integer: true, min: 1 });
        break;
      case '--api-workers':
        opts.apiWorkers = parseNumberFlag(flag, nextVal(), { integer: true, min: 1 });
        break;
      case '--reconnect-interval-sec':
        opts.reconnectIntervalSec = parseNumberFlag(flag, nextVal(), { min: 1 });
        break;
      case '--max-rss-growth-pct':
        opts.maxRssGrowthPct = parseNumberFlag(flag, nextVal(), { min: 0 });
        break;
      case '--max-fd-delta':
        opts.maxFdDelta = parseNumberFlag(flag, nextVal(), { integer: true, min: 0 });
        break;
      case '--database-url':
        opts.databaseUrl = nextVal();
        if (!opts.databaseUrl) throw new Error('Missing value for --database-url');
        break;
      case '--admin-email':
        opts.adminEmail = nextVal();
        if (!opts.adminEmail) throw new Error('Missing value for --admin-email');
        break;
      case '--admin-password':
        opts.adminPassword = nextVal();
        if (!opts.adminPassword) throw new Error('Missing value for --admin-password');
        break;
      case '--server-bin':
        opts.serverBin = nextVal();
        if (!opts.serverBin) throw new Error('Missing value for --server-bin');
        break;
      case '--report-out':
        opts.reportOut = nextVal();
        if (!opts.reportOut) throw new Error('Missing value for --report-out');
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!warmupExplicit) {
    opts.warmupSec = Math.min(DEFAULT_OPTIONS.warmupSec, Math.floor(opts.durationSec / 4));
  }
  if (!sampleExplicit) {
    opts.sampleIntervalSec = Math.min(
      DEFAULT_OPTIONS.sampleIntervalSec,
      Math.max(2, Math.floor(opts.durationSec / 5)),
    );
  }

  return opts;
}

/**
 * Incremental WHATWG Server-Sent Events (SSE) frame parser.
 * Handles arbitrary chunk boundaries, CRLF/LF newlines, multi-line `data:`,
 * `id:`, `event:`, and `: comment` keep-alives.
 */
export class SseFrameParser {
  constructor() {
    this.buffer = '';
  }

  /**
   * Feeds a raw UTF-8 string or Buffer chunk and returns all completed frames.
   *
   * @param {string | Buffer} chunk
   * @returns {Array<{ id: string | null, event: string | null, data: string, json: object | null }>}
   */
  feed(chunk) {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.length === 0) return [];
    this.buffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    const frames = [];
    let sepIdx = this.buffer.indexOf('\n\n');
    while (sepIdx !== -1) {
      const rawBlock = this.buffer.slice(0, sepIdx);
      this.buffer = this.buffer.slice(sepIdx + 2);
      const parsed = this.#parseBlock(rawBlock);
      if (parsed !== null) {
        frames.push(parsed);
      }
      sepIdx = this.buffer.indexOf('\n\n');
    }
    return frames;
  }

  #parseBlock(rawBlock) {
    let id = null;
    let event = null;
    const dataLines = [];

    for (const line of rawBlock.split('\n')) {
      if (line.length === 0 || line.startsWith(':')) {
        continue;
      }
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }

      if (field === 'id') {
        id = value.trim();
      } else if (field === 'event') {
        event = value.trim();
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }

    if (dataLines.length === 0 && event === null) {
      return null;
    }

    const data = dataLines.join('\n');
    let json = null;
    if (data.length > 0) {
      try {
        json = JSON.parse(data);
      } catch {
        json = null;
      }
    }
    return { id, event, data, json };
  }
}

/**
 * Tracks SSE event revision monotonicity, resync resets, and silent-drop gaps
 * for a single SSE client across `?since=<rev>` reconnects.
 */
export class SseRevTracker {
  /**
   * @param {{ expectContiguous?: boolean, maxSamples?: number }} [options]
   */
  constructor({ expectContiguous = true, maxSamples = 10 } = {}) {
    this.expectContiguous = expectContiguous;
    this.maxSamples = maxSamples;
    this.lastRev = null;
    this.awaitingPostResync = false;
    this.eventCount = 0;
    this.heartbeatCount = 0;
    this.resyncCount = 0;
    this.outOfOrderCount = 0;
    this.droppedCount = 0;
    this.anomalies = [];
  }

  #recordAnomaly(entry) {
    if (this.anomalies.length < this.maxSamples) {
      this.anomalies.push(entry);
    }
  }

  #extractRev(frame) {
    if (frame?.json && typeof frame.json.rev === 'number' && Number.isInteger(frame.json.rev)) {
      return frame.json.rev;
    }
    if (frame?.id !== null && frame?.id !== undefined && frame.id !== '') {
      const parsed = Number(frame.id);
      if (Number.isInteger(parsed) && parsed >= 0) return parsed;
    }
    return null;
  }

  /**
   * Processes one parsed SSE frame and updates sequence counters.
   *
   * @param {{ id: string | null, event: string | null, data: string, json: any }} frame
   */
  onFrame(frame) {
    const payloadType = frame?.json?.type ?? null;
    const rev = this.#extractRev(frame);

    if (payloadType === 'heartbeat' || frame?.event === 'heartbeat') {
      this.heartbeatCount += 1;
      return { kind: 'heartbeat', rev };
    }

    if (
      frame?.event === 'resync' ||
      frame?.event === 'resync_required' ||
      payloadType === 'resync_required'
    ) {
      this.resyncCount += 1;
      const currentRev =
        typeof frame?.json?.current_rev === 'number' && Number.isInteger(frame.json.current_rev)
          ? frame.json.current_rev
          : rev;
      if (currentRev !== null) {
        this.lastRev = currentRev;
      }
      this.awaitingPostResync = true;
      return { kind: 'resync', rev: this.lastRev };
    }

    this.eventCount += 1;
    if (rev === null) {
      return { kind: 'event', rev: null };
    }

    if (this.lastRev === null) {
      this.lastRev = rev;
      this.awaitingPostResync = false;
      return { kind: 'event', rev };
    }

    if (rev <= this.lastRev) {
      this.outOfOrderCount += 1;
      this.#recordAnomaly({
        kind: 'out_of_order',
        rev,
        lastRev: this.lastRev,
        type: payloadType,
      });
      return { kind: 'out_of_order', rev, lastRev: this.lastRev };
    }

    if (this.expectContiguous && !this.awaitingPostResync && rev > this.lastRev + 1) {
      const gap = rev - this.lastRev - 1;
      this.droppedCount += gap;
      this.#recordAnomaly({
        kind: 'dropped',
        expectedRev: this.lastRev + 1,
        gotRev: rev,
        gap,
        type: payloadType,
      });
      this.lastRev = rev;
      return { kind: 'dropped', rev, gap };
    }

    this.lastRev = rev;
    this.awaitingPostResync = false;
    return { kind: 'event', rev };
  }
}

/**
 * Computes latency summary percentiles (ms) from an array of durations.
 *
 * @param {number[]} samples
 */
export function summarizeLatencies(samples) {
  if (!samples || samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (pct) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: pick(50),
    p95Ms: pick(95),
    p99Ms: pick(99),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

/**
 * Evaluates a soak telemetry report against hard pass/fail thresholds.
 * Pure function suitable for deterministic unit testing.
 *
 * @param {object} report
 * @param {{ maxRssGrowthPct?: number, maxFdDelta?: number }} [thresholds]
 */
export function evaluateSoakReport(report, thresholds = {}) {
  const maxRssGrowthPct = thresholds.maxRssGrowthPct ?? DEFAULT_OPTIONS.maxRssGrowthPct;
  const maxFdDelta = thresholds.maxFdDelta ?? DEFAULT_OPTIONS.maxFdDelta;
  const failures = [];

  if ((report.panics ?? 0) !== 0) {
    failures.push(`panics=${report.panics} (expected 0)`);
  }
  if (report.serverExitedEarly) {
    failures.push('server exited early before soak completion');
  }
  if (!report.cleanShutdown) {
    failures.push('server did not exit cleanly with code 0 on SIGTERM');
  }
  if ((report.http5xx ?? 0) !== 0) {
    failures.push(`http5xx=${report.http5xx} (expected 0)`);
  }
  if ((report.totalApiRequests ?? 0) <= 0) {
    failures.push(`totalApiRequests=${report.totalApiRequests ?? 0} (expected > 0)`);
  }
  if ((report.totalSseEvents ?? 0) <= 0) {
    failures.push(`totalSseEvents=${report.totalSseEvents ?? 0} (expected > 0)`);
  }
  if ((report.totalSseReconnects ?? 0) <= 0) {
    failures.push(`totalSseReconnects=${report.totalSseReconnects ?? 0} (expected > 0)`);
  }
  if ((report.outOfOrderEvents ?? 0) !== 0) {
    failures.push(`outOfOrderEvents=${report.outOfOrderEvents} (expected 0)`);
  }
  if ((report.droppedEvents ?? 0) !== 0) {
    failures.push(`droppedEvents=${report.droppedEvents} (expected 0)`);
  }

  const baselineRssKb = report.baselineRssKb ?? 0;
  const peakSteadyRssKb = report.peakSteadyRssKb ?? 0;
  let rssGrowthPct = 0;
  if (baselineRssKb <= 0) {
    failures.push(`baselineRssKb=${baselineRssKb} (expected > 0)`);
  } else {
    rssGrowthPct = ((peakSteadyRssKb - baselineRssKb) / baselineRssKb) * 100;
    if (rssGrowthPct > maxRssGrowthPct) {
      failures.push(
        `rssGrowthPct=${rssGrowthPct.toFixed(2)}% > maxRssGrowthPct=${maxRssGrowthPct}% (baseline=${baselineRssKb}KiB peak=${peakSteadyRssKb}KiB)`,
      );
    }
  }

  const preSseFdCount = report.preSseFdCount ?? 0;
  const postDrainFdCount = report.postDrainFdCount ?? 0;
  const postDrainFdDelta = postDrainFdCount - preSseFdCount;
  if (postDrainFdDelta > maxFdDelta) {
    failures.push(
      `postDrainFdDelta=${postDrainFdDelta} > maxFdDelta=${maxFdDelta} (preSse=${preSseFdCount} postDrain=${postDrainFdCount})`,
    );
  }

  const baselineFdCount = report.baselineFdCount ?? 0;
  const peakSteadyFdCount = report.peakSteadyFdCount ?? 0;
  const steadyFdDelta = peakSteadyFdCount - baselineFdCount;
  if (steadyFdDelta > maxFdDelta) {
    failures.push(
      `steadyFdDelta=${steadyFdDelta} > maxFdDelta=${maxFdDelta} (baseline=${baselineFdCount} peak=${peakSteadyFdCount})`,
    );
  }

  return {
    ok: failures.length === 0,
    failures,
    metrics: {
      rssGrowthPct: Number(rssGrowthPct.toFixed(2)),
      postDrainFdDelta,
      steadyFdDelta,
    },
  };
}

function sampleRssKb(pid) {
  try {
    const rssRaw = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const rssKb = Number.parseInt(rssRaw, 10);
    if (Number.isFinite(rssKb) && rssKb >= 0) {
      return rssKb;
    }
  } catch (err) {
    // On macOS, setuid /bin/ps can fail with EPERM inside hardened/no_new_privs runners.
    if (process.platform === 'linux') {
      const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(statusText);
      if (m) return Number.parseInt(m[1], 10);
    } else if (process.platform === 'darwin') {
      const pyScript =
        'import ctypes, sys; ' +
        'lp = ctypes.CDLL("/usr/lib/libSystem.B.dylib"); ' +
        'buf = (ctypes.c_uint64 * 12)(); ' +
        'r = lp.proc_pidinfo(int(sys.argv[1]), 4, 0, buf, ctypes.sizeof(buf)); ' +
        'print(buf[1] // 1024 if r > 0 else -1)';
      const raw = execFileSync('python3', ['-c', pyScript, String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      const rssKb = Number.parseInt(raw, 10);
      if (Number.isFinite(rssKb) && rssKb >= 0) {
        return rssKb;
      }
    }
    throw err;
  }
  throw new Error(`Unable to sample RSS for pid ${pid}`);
}

/**
 * Samples process RSS (KiB) and open file descriptor count for a live PID.
 * Uses `/proc/<pid>/fd` on Linux and `lsof -nP -p <pid>` on macOS without a shell.
 *
 * @param {number} pid
 * @returns {{ rssKb: number, fdCount: number }}
 */
export function sampleProcessStats(pid) {
  const rssKb = sampleRssKb(pid);

  let fdCount = 0;
  if (process.platform === 'linux') {
    fdCount = fs.readdirSync(`/proc/${pid}/fd`).length;
  } else {
    const lsofOut = execFileSync('lsof', ['-nP', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const seenFds = new Set();
    const lines = lsofOut.split('\n');
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(/\s+/);
      const fdCol = cols[3] ?? '';
      if (/^\d+[rwu]?$/i.test(fdCol)) {
        seenFds.add(fdCol);
      }
    }
    fdCount = seenFds.size;
  }

  return { rssKb, fdCount };
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, LOOPBACK_HOST, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate an ephemeral loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function resolveServerBinary(explicitBin) {
  if (explicitBin) {
    const resolved = path.resolve(explicitBin);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified --server-bin does not exist: ${resolved}`);
    }
    return resolved;
  }
  const releaseBin = path.join(SERVER_DIR, 'target', 'release', 'fdbased');
  if (fs.existsSync(releaseBin)) return releaseBin;
  const debugBin = path.join(SERVER_DIR, 'target', 'debug', 'fdbased');
  if (fs.existsSync(debugBin)) return debugBin;

  console.error('[soak-test] building server/target/debug/fdbased via cargo build --bin fdbased ...');
  execFileSync('cargo', ['build', '--bin', 'fdbased'], {
    cwd: SERVER_DIR,
    stdio: 'inherit',
  });
  if (!fs.existsSync(debugBin)) {
    throw new Error(`Expected fdbased binary at ${debugBin} after cargo build`);
  }
  return debugBin;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpRequestJson({ host, port, agent, method, reqPath, token = null, body = undefined, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const started = performance.now();
    const req = http.request(
      {
        host,
        port,
        path: reqPath,
        method,
        headers,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const durationMs = performance.now() - started;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text.length > 0) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          resolve({ status: res.statusCode ?? 0, json, text, durationMs });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms (${method} ${reqPath})`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForHealthz({ host, port, agent, child, stderrChunks, timeoutMs = 30_000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `fdbased exited prematurely (code=${child.exitCode}):\n${stderrChunks.join('')}`,
      );
    }
    try {
      const res = await httpRequestJson({
        host,
        port,
        agent,
        method: 'GET',
        reqPath: '/healthz',
        timeoutMs: 2_000,
      });
      if (res.status === 200) return;
    } catch {
      // Server still booting.
    }
    await sleep(150);
  }
  throw new Error(
    `Timed out waiting for http://${host}:${port}/healthz after ${timeoutMs}ms.\nStderr:\n${stderrChunks.join('')}`,
  );
}

async function bootstrapWorkspace({ host, port, agent, adminEmail, adminPassword }) {
  const statusRes = await httpRequestJson({
    host,
    port,
    agent,
    method: 'GET',
    reqPath: '/api/v1/setup/status',
  });
  if (statusRes.status !== 200) {
    throw new Error(`GET /api/v1/setup/status failed (${statusRes.status}): ${statusRes.text}`);
  }

  let token;
  let spaceId;
  const runTag = crypto.randomBytes(4).toString('hex');

  if (!statusRes.json?.initialized) {
    const email = adminEmail || `soak-${runTag}@fdbase.local`;
    const password = adminPassword || `SoakPass-${runTag}-123!`;
    const initRes = await httpRequestJson({
      host,
      port,
      agent,
      method: 'POST',
      reqPath: '/api/v1/setup/init',
      body: {
        site_name: `FDBase Soak ${runTag}`,
        admin_email: email,
        admin_display_name: 'Soak Operator',
        admin_password: password,
        default_space_name: `Soak Space ${runTag}`,
      },
    });
    if (initRes.status !== 201) {
      throw new Error(`POST /api/v1/setup/init failed (${initRes.status}): ${initRes.text}`);
    }
    token = initRes.json?.token;
    spaceId = initRes.json?.default_space?.id;
  } else {
    if (!adminEmail || !adminPassword) {
      throw new Error(
        'Target DATABASE_URL is already initialized. Pass a fresh isolated --database-url, or provide --admin-email and --admin-password.',
      );
    }
    const loginRes = await httpRequestJson({
      host,
      port,
      agent,
      method: 'POST',
      reqPath: '/api/v1/auth/login',
      body: { email: adminEmail, password: adminPassword },
    });
    if (loginRes.status !== 200) {
      throw new Error(`POST /api/v1/auth/login failed (${loginRes.status}): ${loginRes.text}`);
    }
    token = loginRes.json?.token;
    const spaceRes = await httpRequestJson({
      host,
      port,
      agent,
      method: 'POST',
      reqPath: '/api/v1/spaces',
      token,
      body: { name: `Soak Space ${runTag}` },
    });
    if (spaceRes.status === 201 && spaceRes.json?.id) {
      spaceId = spaceRes.json.id;
    } else {
      const listRes = await httpRequestJson({
        host,
        port,
        agent,
        method: 'GET',
        reqPath: '/api/v1/spaces',
        token,
      });
      spaceId = Array.isArray(listRes.json) ? listRes.json[0]?.id : null;
    }
  }

  if (!token || !spaceId) {
    throw new Error('Bootstrap did not yield a valid JWT token and space_id');
  }

  const folderRes = await httpRequestJson({
    host,
    port,
    agent,
    method: 'POST',
    reqPath: '/api/v1/kb/folders',
    token,
    body: { space_id: spaceId, name: `Soak Folder ${runTag}` },
  });
  if (folderRes.status !== 201) {
    throw new Error(`POST /api/v1/kb/folders failed (${folderRes.status}): ${folderRes.text}`);
  }
  const folderId = folderRes.json?.id;

  const tableRes = await httpRequestJson({
    host,
    port,
    agent,
    method: 'POST',
    reqPath: '/api/v1/tables',
    token,
    body: {
      space_id: spaceId,
      name: `Soak Table ${runTag}`,
      description: 'Mixed soak endurance workload table',
      fields: [
        { key: 'title', name: 'Title', field_type: 'text', required: true },
        { key: 'worker', name: 'Worker', field_type: 'text', required: false },
      ],
    },
  });
  if (tableRes.status !== 201) {
    throw new Error(`POST /api/v1/tables failed (${tableRes.status}): ${tableRes.text}`);
  }
  const tableId = tableRes.json?.table?.id;

  const convRes = await httpRequestJson({
    host,
    port,
    agent,
    method: 'POST',
    reqPath: '/api/v1/conversations',
    token,
    body: { space_id: spaceId, title: `Soak Initial Chat ${runTag}` },
  });
  if (convRes.status !== 201) {
    throw new Error(`POST /api/v1/conversations failed (${convRes.status}): ${convRes.text}`);
  }

  return { token, spaceId, folderId, tableId, runTag };
}

class ManagedSseClient {
  constructor({ index, totalClients, host, port, token, agent, reconnectIntervalMs }) {
    this.index = index;
    this.totalClients = totalClients;
    this.host = host;
    this.port = port;
    this.token = token;
    this.agent = agent;
    this.reconnectIntervalMs = reconnectIntervalMs;

    this.tracker = new SseRevTracker({ expectContiguous: true });
    this.connected = false;
    this.reconnects = 0;
    this.connectionErrors = 0;
    this.stopping = false;
    this.intentionalClose = false;

    this.req = null;
    this.res = null;
    this.reconnectTimer = null;
    this.retryTimer = null;
  }

  start() {
    return new Promise((resolve) => {
      this.#connect(false, resolve);
    });
  }

  #scheduleReconnect() {
    if (this.stopping) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const staggerMs =
      this.reconnects === 0
        ? Math.max(
            500,
            Math.floor(((this.index + 1) / (this.totalClients + 1)) * this.reconnectIntervalMs),
          )
        : this.reconnectIntervalMs + ((this.index * 97) % 500);
    this.reconnectTimer = setTimeout(() => {
      if (this.stopping) return;
      this.intentionalClose = true;
      this.#destroyCurrentSocket();
      const backoffMs = 100 + (this.index % 5) * 40;
      this.retryTimer = setTimeout(() => {
        if (this.stopping) return;
        this.intentionalClose = false;
        this.#connect(true);
      }, backoffMs);
    }, staggerMs);
  }

  #destroyCurrentSocket() {
    if (this.res) {
      const res = this.res;
      this.res = null;
      res.removeAllListeners();
      res.on('error', () => {});
      res.destroy();
    }
    if (this.req) {
      const req = this.req;
      this.req = null;
      req.removeAllListeners();
      req.on('error', () => {});
      req.destroy();
    }
    this.connected = false;
  }

  #connect(isReconnect, onInitialConnect = null) {
    if (this.stopping) {
      if (onInitialConnect) onInitialConnect(false);
      return;
    }

    const parser = new SseFrameParser();
    const since = this.tracker.lastRev;
    const reqPath =
      since !== null
        ? `/api/v1/events/stream?since=${encodeURIComponent(String(since))}`
        : '/api/v1/events/stream';

    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'text/event-stream',
      Connection: 'close',
    };
    if (since !== null) {
      headers['Last-Event-ID'] = String(since);
    }

    let settledInitial = false;
    const finishInitial = (ok) => {
      if (!settledInitial && onInitialConnect) {
        settledInitial = true;
        onInitialConnect(ok);
      }
    };

    const req = http.request(
      {
        host: this.host,
        port: this.port,
        path: reqPath,
        method: 'GET',
        headers,
        agent: this.agent,
      },
      (res) => {
        this.res = res;
        if (res.statusCode !== 200) {
          this.connectionErrors += 1;
          res.resume();
          finishInitial(false);
          if (!this.stopping) {
            this.retryTimer = setTimeout(() => this.#connect(true), 250);
          }
          return;
        }

        this.connected = true;
        if (isReconnect) {
          this.reconnects += 1;
        }
        finishInitial(true);
        this.#scheduleReconnect();

        res.on('data', (chunk) => {
          if (this.stopping) return;
          const frames = parser.feed(chunk);
          for (const frame of frames) {
            this.tracker.onFrame(frame);
          }
        });

        res.on('end', () => {
          this.connected = false;
          if (!this.stopping && !this.intentionalClose) {
            this.connectionErrors += 1;
            this.retryTimer = setTimeout(() => this.#connect(true), 250);
          }
        });

        res.on('error', () => {
          this.connected = false;
          if (!this.stopping && !this.intentionalClose) {
            this.connectionErrors += 1;
            this.retryTimer = setTimeout(() => this.#connect(true), 250);
          }
        });
      },
    );

    this.req = req;
    req.on('error', () => {
      this.connected = false;
      finishInitial(false);
      if (!this.stopping && !this.intentionalClose) {
        this.connectionErrors += 1;
        this.retryTimer = setTimeout(() => this.#connect(true), 250);
      }
    });
    req.end();
  }

  stop() {
    this.stopping = true;
    this.intentionalClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.#destroyCurrentSocket();
  }
}

async function runApiWorker({
  workerId,
  host,
  port,
  agent,
  token,
  spaceId,
  folderId,
  tableId,
  shouldStop,
  stats,
}) {
  let seq = 0;

  const call = async (category, method, reqPath, body) => {
    try {
      const res = await httpRequestJson({ host, port, agent, method, reqPath, token, body });
      stats.totalRequests += 1;
      stats.byCategory[category] = (stats.byCategory[category] ?? 0) + 1;
      stats.latencies.push(res.durationMs);
      if (res.status >= 500) {
        stats.http5xx += 1;
      }
      return res;
    } catch {
      if (!shouldStop()) {
        stats.networkErrors += 1;
      }
      return null;
    }
  };

  while (!shouldStop()) {
    seq += 1;
    const mode = (workerId + seq) % 4;

    if (mode === 0) {
      // Approvals: creates + decides -> drives high-frequency ApprovalCreated & ApprovalDecided SSE events
      const createRes = await call('approvals', 'POST', '/api/v1/approvals', {
        space_id: spaceId,
        action_kind: 'soak.heartbeat_check',
        title: `Soak Approval w${workerId}-${seq}`,
        summary: 'Automated soak harness approval cycle',
        payload_json: { worker: workerId, seq },
        risk_level: 'low',
      });
      await call('approvals', 'GET', `/api/v1/approvals?space_id=${encodeURIComponent(spaceId)}`);
      const approvalId = createRes?.json?.id;
      if (approvalId && !shouldStop()) {
        await call('approvals', 'POST', `/api/v1/approvals/${approvalId}/decide`, {
          decision: 'reject',
          note: 'soak cleanup',
        });
      }
    } else if (mode === 1) {
      // KB: create -> get -> patch -> search -> delete (emits SystemEvent::Removed)
      const createRes = await call('kb', 'POST', '/api/v1/kb/documents', {
        space_id: spaceId,
        folder_id: folderId,
        title: `Soak Doc w${workerId}-${seq}`,
        content_md: `# Soak Doc\n\nWorker ${workerId} iteration ${seq} endurance payload.`,
      });
      const docId = createRes?.json?.id;
      if (docId && !shouldStop()) {
        await call('kb', 'GET', `/api/v1/kb/documents/${docId}`);
        await call('kb', 'PATCH', `/api/v1/kb/documents/${docId}`, {
          content_md: `# Soak Doc Updated\n\nWorker ${workerId} iteration ${seq} updated.`,
        });
        await call(
          'kb',
          'GET',
          `/api/v1/kb/search?q=endurance&space_id=${encodeURIComponent(spaceId)}&limit=10`,
        );
        await call('kb', 'DELETE', `/api/v1/kb/documents/${docId}`);
      }
    } else if (mode === 2) {
      // Tables: create record -> query -> update -> delete
      const createRes = await call('tables', 'POST', `/api/v1/tables/${tableId}/records`, {
        data: { title: `Row w${workerId}-${seq}`, worker: `w${workerId}` },
      });
      const recId = createRes?.json?.id;
      if (recId && !shouldStop()) {
        await call('tables', 'GET', `/api/v1/tables/${tableId}/records?limit=20`);
        await call('tables', 'PATCH', `/api/v1/tables/${tableId}/records/${recId}`, {
          data: { title: `Row w${workerId}-${seq} updated` },
        });
        await call('tables', 'DELETE', `/api/v1/tables/${tableId}/records/${recId}`);
      }
    } else {
      // Chat: create conversation -> list -> delete (emits SystemEvent::Removed)
      const createRes = await call('chat', 'POST', '/api/v1/conversations', {
        space_id: spaceId,
        title: `Soak Chat w${workerId}-${seq}`,
      });
      await call('chat', 'GET', `/api/v1/conversations?space_id=${encodeURIComponent(spaceId)}`);
      const convId = createRes?.json?.id;
      if (convId && !shouldStop()) {
        await call('chat', 'DELETE', `/api/v1/conversations/${convId}`);
      }
    }

    if (!shouldStop()) {
      await sleep(30);
    }
  }
}

async function stopChildCleanly(child, timeoutMs = 5_000) {
  if (child.exitCode !== null) {
    return child.exitCode === 0;
  }
  child.kill('SIGTERM');
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
      resolve(false);
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 && signal === null);
    });
  });
}

export async function runSoakTest(opts) {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const binaryPath = resolveServerBinary(opts.serverBin);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-soak-'));
  const port = await findFreePort();
  const bindAddr = `${LOOPBACK_HOST}:${port}`;

  const apiAgent = new http.Agent({ keepAlive: true, maxSockets: Math.max(16, opts.apiWorkers * 4) });
  const sseAgent = new http.Agent({ keepAlive: false, maxSockets: Infinity });

  const stderrChunks = [];
  let panics = 0;
  let serverExitedEarly = false;
  let soakStopped = false;

  const child = spawn(binaryPath, ['serve'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      DATABASE_URL: opts.databaseUrl,
      FDBASE_BIND_ADDR: bindAddr,
      FDBASE_DATA_DIR: tmpDir,
      FDBASE_WEB_DIST_DIR: WEB_DIST_DIR,
      FDBASE_BLOB_BACKEND: 'local',
      RUST_LOG: 'warn,fdbased=info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stderr?.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrChunks.push(text);
    if (PANIC_PATTERN.test(text)) {
      panics += 1;
    }
  });
  child.on('exit', () => {
    if (!soakStopped) {
      serverExitedEarly = true;
    }
  });

  const sseClients = [];
  let stopWorkersFlag = false;
  const workerPromises = [];

  const handleSignal = () => {
    stopWorkersFlag = true;
    soakStopped = true;
    for (const c of sseClients) c.stop();
    apiAgent.destroy();
    sseAgent.destroy();
    if (child.exitCode === null) child.kill('SIGTERM');
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    await waitForHealthz({
      host: LOOPBACK_HOST,
      port,
      agent: apiAgent,
      child,
      stderrChunks,
    });

    const ctx = await bootstrapWorkspace({
      host: LOOPBACK_HOST,
      port,
      agent: apiAgent,
      adminEmail: opts.adminEmail,
      adminPassword: opts.adminPassword,
    });

    const preSseStats = sampleProcessStats(child.pid);

    for (let i = 0; i < opts.sseClients; i += 1) {
      sseClients.push(
        new ManagedSseClient({
          index: i,
          totalClients: opts.sseClients,
          host: LOOPBACK_HOST,
          port,
          token: ctx.token,
          agent: sseAgent,
          reconnectIntervalMs: opts.reconnectIntervalSec * 1000,
        }),
      );
    }
    await Promise.all(sseClients.map((c) => c.start()));

    const apiStats = {
      totalRequests: 0,
      http5xx: 0,
      networkErrors: 0,
      byCategory: { approvals: 0, kb: 0, tables: 0, chat: 0 },
      latencies: [],
    };

    for (let w = 0; w < opts.apiWorkers; w += 1) {
      workerPromises.push(
        runApiWorker({
          workerId: w,
          host: LOOPBACK_HOST,
          port,
          agent: apiAgent,
          token: ctx.token,
          spaceId: ctx.spaceId,
          folderId: ctx.folderId,
          tableId: ctx.tableId,
          shouldStop: () => stopWorkersFlag || serverExitedEarly,
          stats: apiStats,
        }),
      );
    }

    // Warmup phase
    if (opts.warmupSec > 0 && !serverExitedEarly) {
      await sleep(opts.warmupSec * 1000);
    }

    const baselineStats = serverExitedEarly
      ? { rssKb: 0, fdCount: 0 }
      : sampleProcessStats(child.pid);

    const steadySamples = [
      {
        elapsedSec: opts.warmupSec,
        rssKb: baselineStats.rssKb,
        fdCount: baselineStats.fdCount,
      },
    ];
    let peakSteadyRssKb = baselineStats.rssKb;
    let peakSteadyFdCount = baselineStats.fdCount;

    const steadyDurationMs = Math.max(1_000, (opts.durationSec - opts.warmupSec) * 1000);
    const steadyEnd = Date.now() + steadyDurationMs;
    const sampleIntervalMs = opts.sampleIntervalSec * 1000;

    while (Date.now() < steadyEnd && !serverExitedEarly) {
      const waitMs = Math.min(sampleIntervalMs, Math.max(0, steadyEnd - Date.now()));
      if (waitMs > 0) await sleep(waitMs);
      if (serverExitedEarly) break;
      const sample = sampleProcessStats(child.pid);
      const elapsedSec = Number(((performance.now() - startedMs) / 1000).toFixed(1));
      steadySamples.push({ elapsedSec, rssKb: sample.rssKb, fdCount: sample.fdCount });
      if (sample.rssKb > peakSteadyRssKb) peakSteadyRssKb = sample.rssKb;
      if (sample.fdCount > peakSteadyFdCount) peakSteadyFdCount = sample.fdCount;
    }

    // Stop workers & drain all sockets cleanly
    stopWorkersFlag = true;
    await Promise.allSettled(workerPromises);
    for (const c of sseClients) c.stop();
    apiAgent.destroy();
    sseAgent.destroy();

    await sleep(3_000);

    const postDrainStats = serverExitedEarly
      ? { rssKb: 0, fdCount: 0 }
      : sampleProcessStats(child.pid);

    soakStopped = true;
    const cleanShutdown = await stopChildCleanly(child, 5_000);

    let totalSseEvents = 0;
    let totalSseHeartbeats = 0;
    let totalSseResyncs = 0;
    let totalSseReconnects = 0;
    let totalSseConnectionErrors = 0;
    let outOfOrderEvents = 0;
    let droppedEvents = 0;
    const sseAnomalies = [];

    for (const c of sseClients) {
      totalSseEvents += c.tracker.eventCount;
      totalSseHeartbeats += c.tracker.heartbeatCount;
      totalSseResyncs += c.tracker.resyncCount;
      totalSseReconnects += c.reconnects;
      totalSseConnectionErrors += c.connectionErrors;
      outOfOrderEvents += c.tracker.outOfOrderCount;
      droppedEvents += c.tracker.droppedCount;
      if (sseAnomalies.length < 10 && c.tracker.anomalies.length > 0) {
        sseAnomalies.push({ client: c.index, anomalies: c.tracker.anomalies.slice(0, 3) });
      }
    }

    const report = {
      startedAt,
      finishedAt: new Date().toISOString(),
      durationSec: Number(((performance.now() - startedMs) / 1000).toFixed(2)),
      config: {
        durationSec: opts.durationSec,
        warmupSec: opts.warmupSec,
        sampleIntervalSec: opts.sampleIntervalSec,
        sseClients: opts.sseClients,
        apiWorkers: opts.apiWorkers,
        reconnectIntervalSec: opts.reconnectIntervalSec,
        maxRssGrowthPct: opts.maxRssGrowthPct,
        maxFdDelta: opts.maxFdDelta,
      },
      panics,
      serverExitedEarly,
      cleanShutdown,
      totalApiRequests: apiStats.totalRequests,
      apiByCategory: apiStats.byCategory,
      apiLatencyMs: summarizeLatencies(apiStats.latencies),
      http5xx: apiStats.http5xx,
      networkErrors: apiStats.networkErrors,
      totalSseEvents,
      totalSseHeartbeats,
      totalSseResyncs,
      totalSseReconnects,
      totalSseConnectionErrors,
      outOfOrderEvents,
      droppedEvents,
      sseAnomalies,
      preSseRssKb: preSseStats.rssKb,
      preSseFdCount: preSseStats.fdCount,
      baselineRssKb: baselineStats.rssKb,
      baselineFdCount: baselineStats.fdCount,
      peakSteadyRssKb,
      peakSteadyFdCount,
      postDrainRssKb: postDrainStats.rssKb,
      postDrainFdCount: postDrainStats.fdCount,
      samples: steadySamples,
    };

    const evaluation = evaluateSoakReport(report, {
      maxRssGrowthPct: opts.maxRssGrowthPct,
      maxFdDelta: opts.maxFdDelta,
    });
    report.evaluation = evaluation;

    if (opts.reportOut) {
      const outPath = path.resolve(opts.reportOut);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return report;
  } finally {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    stopWorkersFlag = true;
    soakStopped = true;
    for (const c of sseClients) c.stop();
    apiAgent.destroy();
    sseAgent.destroy();
    await stopChildCleanly(child, 5_000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function formatSummaryLine(report) {
  const { evaluation } = report;
  const tag = evaluation.ok ? '[PASS]' : '[FAIL]';
  const metrics = evaluation.metrics;
  const base = `${tag} soak-test: duration=${report.durationSec}s api=${report.totalApiRequests} (5xx=${report.http5xx}, p95=${report.apiLatencyMs.p95Ms}ms) sse_events=${report.totalSseEvents} reconnects=${report.totalSseReconnects} resyncs=${report.totalSseResyncs} ooo=${report.outOfOrderEvents} dropped=${report.droppedEvents} rss_growth=${metrics.rssGrowthPct}% fd_delta(steady=${metrics.steadyFdDelta},drain=${metrics.postDrainFdDelta}) panics=${report.panics}`;
  if (evaluation.ok) return base;
  return `${base} — ${evaluation.failures.join('; ')}`;
}

function printHelp() {
  console.log(`Usage: node tools/soak-test.mjs [options]

Options:
  --duration-sec <n>           Total soak duration in seconds (default: 900)
  --warmup-sec <n>             Warmup period before baseline sample (default: 10)
  --sample-interval-sec <n>    RSS/FD sampling interval in seconds (default: 15)
  --sse-clients <n>            Concurrent SSE client streams (default: 100)
  --api-workers <n>            Concurrent mixed API read/write workers (default: 6)
  --reconnect-interval-sec <n> Per-client SSE ?since=<rev> reconnect period (default: 20)
  --max-rss-growth-pct <n>     Max steady-state RSS growth percent (default: 20)
  --max-fd-delta <n>           Max steady-state / post-drain FD delta (default: 64)
  --database-url <url>         PostgreSQL 17 connection URL (or DATABASE_URL env)
  --admin-email <email>        Admin email (only needed if DB is already initialized)
  --admin-password <pass>      Admin password (only needed if DB is already initialized)
  --server-bin <path>          Path to fdbased binary
  --report-out <path>          Write structured JSON report to path
  -h, --help                   Show this help message`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const report = await runSoakTest(opts);
  console.log(formatSummaryLine(report));
  if (!report.evaluation.ok) {
    process.exit(1);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;

if (isMain) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[FAIL] soak-test: ${message}`);
    process.exit(1);
  });
}
