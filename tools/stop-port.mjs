#!/usr/bin/env node
/**
 * Safely stop process(es) listening on a TCP port by PID via lsof.
 *
 * Usage:
 *   node tools/stop-port.mjs <port> [<port>...] [--match <substr>] [--timeout <ms>]
 *
 * Safety:
 *   - Never uses `pkill -f` (which can self-kill the invoking shell).
 *   - Never signals this process or any of its parent processes.
 *   - When `--match <substr>` is supplied, only signals PIDs whose command line
 *     contains `<substr>`, preventing accidental termination of unrelated services.
 *   - Sends SIGTERM first, waits up to `--timeout` ms (default 5000), then escalates to SIGKILL.
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 100;

function runCmd(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    });
  } catch (err) {
    return err && typeof err.stdout === 'string' ? err.stdout : '';
  }
}

export function findPortListeners(port) {
  const out = runCmd('lsof', ['-nP', `-tiTCP:${port}`, '-sTCP:LISTEN']);
  const pids = out
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(pids)];
}

export function getProcessCommand(pid) {
  const psOut = runCmd('ps', ['-p', String(pid), '-o', 'command=']).trim();
  if (psOut) return psOut;

  // Fallback on macOS when setuid /bin/ps is blocked by a sandboxed parent shell:
  // read KERN_PROCARGS2 directly via libc sysctl.
  if (process.platform === 'darwin') {
    const pyScript = [
      'import ctypes, sys',
      'pid = int(sys.argv[1])',
      'libc = ctypes.CDLL(None)',
      'mib = (ctypes.c_int * 3)(1, 49, pid)',
      'size = ctypes.c_size_t(0)',
      'if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value < 4: sys.exit(1)',
      'buf = ctypes.create_string_buffer(size.value)',
      'if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0: sys.exit(1)',
      'raw = buf.raw[:size.value]',
      'argc = int.from_bytes(raw[:4], "little")',
      'idx = raw.find(b"\\x00", 4)',
      'if idx < 0: sys.exit(1)',
      'while idx < len(raw) and raw[idx] == 0: idx += 1',
      'args = []',
      'for _ in range(argc):',
      '  end = raw.find(b"\\x00", idx)',
      '  if end < 0: break',
      '  args.append(raw[idx:end].decode("utf-8", "replace"))',
      '  idx = end + 1',
      'print(" ".join(args))',
    ].join('\n');
    const sysctlOut = runCmd('python3', ['-c', pyScript, String(pid)]).trim();
    if (sysctlOut) return sysctlOut;
  }

  const lsofOut = runCmd('lsof', ['-nP', '-F', 'c', '-p', String(pid)]);
  const cmdLine = lsofOut
    .split(/\r?\n/)
    .find((line) => line.startsWith('c'));
  return cmdLine ? cmdLine.slice(1).trim() : '';
}

function ownProcessTree() {
  const own = new Set([process.pid]);
  let pid = process.ppid;
  while (pid > 1 && !own.has(pid)) {
    own.add(pid);
    pid = Number(runCmd('ps', ['-o', 'ppid=', '-p', String(pid)]).trim()) || 0;
  }
  return own;
}

function sendSignal(pids, sig) {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {
      // Process already exited.
    }
  }
}

export async function stopPort(
  port,
  { match = '', timeoutMs = DEFAULT_TIMEOUT_MS, log = console.log } = {},
) {
  const own = ownProcessTree();

  const selectTargets = () => {
    const all = findPortListeners(port).filter((pid) => !own.has(pid));
    if (!match) {
      return { matched: all, skipped: [] };
    }
    const matched = [];
    const skipped = [];
    for (const pid of all) {
      const cmdline = getProcessCommand(pid);
      if (cmdline.includes(match)) {
        matched.push(pid);
      } else {
        skipped.push({ pid, cmdline });
      }
    }
    return { matched, skipped };
  };

  let { matched, skipped } = selectTargets();
  if (skipped.length > 0) {
    for (const s of skipped) {
      log(`[stop-port] port ${port}: skipped pid ${s.pid} (command did not match "${match}")`);
    }
  }
  if (matched.length === 0) {
    return { ok: true, stopped: [], skipped: skipped.map((s) => s.pid), remaining: [] };
  }

  const initialTargets = [...matched];
  log(`[stop-port] port ${port}: sending SIGTERM to ${matched.join(', ')}`);
  sendSignal(matched, 'SIGTERM');

  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    ({ matched } = selectTargets());
    if (matched.length === 0) {
      return { ok: true, stopped: initialTargets, skipped: skipped.map((s) => s.pid), remaining: [] };
    }
  }

  if (matched.length > 0) {
    log(`[stop-port] port ${port}: escalating to SIGKILL for ${matched.join(', ')}`);
    sendSignal(matched, 'SIGKILL');
    for (let i = 0; i < 10; i++) {
      await delay(POLL_INTERVAL_MS);
      ({ matched } = selectTargets());
      if (matched.length === 0) break;
    }
  }

  if (matched.length > 0) {
    log(`[stop-port] port ${port}: still held by ${matched.join(', ')}`);
    return { ok: false, stopped: [], skipped: skipped.map((s) => s.pid), remaining: matched };
  }

  return { ok: true, stopped: initialTargets, skipped: skipped.map((s) => s.pid), remaining: [] };
}

export function parseCliArgs(argv) {
  const ports = [];
  let match = '';
  let timeoutMs = DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--match') {
      match = argv[++i] ?? '';
    } else if (arg.startsWith('--match=')) {
      match = arg.slice('--match='.length);
    } else if (arg === '--timeout') {
      timeoutMs = Number(argv[++i]);
    } else if (arg.startsWith('--timeout=')) {
      timeoutMs = Number(arg.slice('--timeout='.length));
    } else {
      const p = Number(arg);
      if (!Number.isInteger(p) || p <= 0 || p > 65535) {
        throw new Error(`Invalid port: ${arg}`);
      }
      ports.push(p);
    }
  }

  if (ports.length === 0 || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error('Usage: node tools/stop-port.mjs <port> [<port>...] [--match <substr>] [--timeout <ms>]');
  }

  return { ports, match, timeoutMs };
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  let allOk = true;
  for (const port of parsed.ports) {
    const res = await stopPort(port, { match: parsed.match, timeoutMs: parsed.timeoutMs });
    if (!res.ok) allOk = false;
  }
  process.exit(allOk ? 0 : 1);
}

const isMain =
  !process.execArgv.includes('--test') &&
  !process.env.NODE_TEST_CONTEXT &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await main();
}
