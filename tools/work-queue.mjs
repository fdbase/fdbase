#!/usr/bin/env node
/**
 * Cross-process local concurrency limiter for heavy builds and test runs.
 *
 * Usage:
 *   node tools/work-queue.mjs status [--slots <N>] [--queue-dir <dir>]
 *   node tools/work-queue.mjs run --label <name> [--slots <N>] [--queue-dir <dir>] -- <cmd...>
 *
 * Storage:
 *   Uses an atomic directory lock (`mkdirSync` EEXIST) + atomic JSON state file rename
 *   under OS tmpdir (zero external dependencies, zero ExperimentalWarning on Node 22).
 *   Dead PIDs (`process.kill(pid, 0)` -> ESRCH) are reclaimed automatically on every poll
 *   so `kill -9` can never permanently deadlock the queue.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DEFAULT_HEAVY_JOBS = 2;
const DEFAULT_POLL_MS = 100;
const LOCK_RETRY_MS = 15;
const LOCK_STALE_MS = 15_000;

export function defaultQueueDir(env = process.env) {
  return env.FDBASE_QUEUE_DIR || path.join(os.tmpdir(), 'fdbase-work-queue');
}

export function heavySlots({ slots, env = process.env } = {}) {
  if (slots !== undefined && slots !== null) {
    const n = Number(slots);
    if (Number.isInteger(n) && n >= 1) return n;
    throw new Error(`Invalid --slots value: ${slots}`);
  }
  const raw = env.FDBASE_HEAVY_JOBS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  return DEFAULT_HEAVY_JOBS;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withDirLock(queueDir, fn) {
  fs.mkdirSync(queueDir, { recursive: true });
  const lockDir = path.join(queueDir, '.lock');
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + 30_000;

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      writeJsonAtomic(ownerFile, { pid: process.pid, createdAt: Date.now() });
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      const owner = readJsonSafe(ownerFile);
      let stale = false;
      if (owner && typeof owner.pid === 'number') {
        if (!isPidAlive(owner.pid)) {
          stale = true;
        }
      } else {
        try {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) stale = true;
        } catch {
          // Lock was just released; retry immediately.
          continue;
        }
      }
      if (stale) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for work-queue lock at ${lockDir}`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function loadState(queueDir) {
  const statePath = path.join(queueDir, 'state.json');
  const parsed = readJsonSafe(statePath);
  if (parsed && Array.isArray(parsed.entries)) {
    return {
      nextId: Number.isInteger(parsed.nextId) ? parsed.nextId : 1,
      entries: parsed.entries,
    };
  }
  return { nextId: 1, entries: [] };
}

function saveState(queueDir, state) {
  writeJsonAtomic(path.join(queueDir, 'state.json'), state);
}

function pruneDeadEntries(state) {
  let reclaimed = 0;
  const alive = [];
  for (const entry of state.entries) {
    if (isPidAlive(entry.pid)) {
      alive.push(entry);
    } else {
      reclaimed += 1;
    }
  }
  state.entries = alive;
  return reclaimed;
}

function promoteWaiting(state, slots) {
  let running = state.entries.filter((e) => e.state === 'running').length;
  for (const entry of state.entries) {
    if (running >= slots) break;
    if (entry.state === 'waiting') {
      entry.state = 'running';
      entry.startedAt = Date.now();
      running += 1;
    }
  }
}

export function getQueueStatus(opts = {}) {
  const queueDir = opts.queueDir || defaultQueueDir(opts.env);
  const slots = heavySlots(opts);
  return withDirLock(queueDir, () => {
    const state = loadState(queueDir);
    const reclaimed = pruneDeadEntries(state);
    promoteWaiting(state, slots);
    if (reclaimed > 0) saveState(queueDir, state);
    return {
      slots,
      reclaimed,
      running: state.entries.filter((e) => e.state === 'running'),
      waiting: state.entries.filter((e) => e.state === 'waiting'),
    };
  });
}

export async function acquireHeavySlot(label, opts = {}) {
  const queueDir = opts.queueDir || defaultQueueDir(opts.env);
  const slots = heavySlots(opts);
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const pid = opts.pid ?? process.pid;
  const signal = opts.signal;
  const say = opts.say ?? ((msg) => console.error(msg));
  const quiet = Boolean(opts.quiet);

  const id = withDirLock(queueDir, () => {
    const state = loadState(queueDir);
    pruneDeadEntries(state);
    const entryId = state.nextId++;
    state.entries.push({
      id: entryId,
      pid,
      label: String(label || 'heavy-job'),
      state: 'waiting',
      createdAt: Date.now(),
      startedAt: null,
    });
    promoteWaiting(state, slots);
    saveState(queueDir, state);
    return entryId;
  });

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    withDirLock(queueDir, () => {
      const state = loadState(queueDir);
      pruneDeadEntries(state);
      state.entries = state.entries.filter((e) => e.id !== id);
      promoteWaiting(state, slots);
      saveState(queueDir, state);
    });
  };

  let announcedWait = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const check = withDirLock(queueDir, () => {
        const state = loadState(queueDir);
        const reclaimed = pruneDeadEntries(state);
        promoteWaiting(state, slots);
        if (reclaimed > 0 || state.entries.some((e) => e.id === id && e.state === 'running')) {
          saveState(queueDir, state);
        }
        const mine = state.entries.find((e) => e.id === id);
        if (!mine) return { gone: true };
        if (mine.state === 'running') return { acquired: true };
        const runningLabels = state.entries
          .filter((e) => e.state === 'running')
          .map((e) => e.label)
          .join(', ');
        return { acquired: false, runningLabels };
      });

      if (check.gone) {
        throw new Error(`Work-queue entry ${id} (${label}) vanished while waiting.`);
      }
      if (check.acquired) {
        return { id, slots, release };
      }
      if (!announcedWait && !quiet) {
        announcedWait = true;
        say(`[QUEUE] ${label}: waiting for heavy slot (${slots} max; active: ${check.runningLabels || 'busy'})`);
      }
      await delay(pollMs, undefined, { signal });
    }
  } catch (err) {
    release();
    throw err;
  }
}

export async function withHeavySlot(label, fn, opts = {}) {
  const lease = await acquireHeavySlot(label, opts);
  try {
    return await fn(lease);
  } finally {
    lease.release();
  }
}

export function parseCliArgs(argv) {
  const cmd = argv[0] || 'status';
  if (cmd === 'status') {
    let slots;
    let queueDir;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--slots') {
        slots = argv[++i];
      } else if (argv[i].startsWith('--slots=')) {
        slots = argv[i].slice('--slots='.length);
      } else if (argv[i] === '--queue-dir') {
        queueDir = argv[++i];
      } else if (argv[i].startsWith('--queue-dir=')) {
        queueDir = argv[i].slice('--queue-dir='.length);
      }
    }
    return { command: 'status', slots, queueDir };
  }

  if (cmd === 'run') {
    const sep = argv.indexOf('--');
    if (sep === -1 || sep === argv.length - 1) {
      throw new Error('Usage: node tools/work-queue.mjs run --label <name> [--slots <N>] -- <cmd...>');
    }
    const flags = argv.slice(1, sep);
    const execArgs = argv.slice(sep + 1);
    let label = '';
    let slots;
    let queueDir;
    let quiet = false;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--label') {
        label = flags[++i] ?? '';
      } else if (flags[i].startsWith('--label=')) {
        label = flags[i].slice('--label='.length);
      } else if (flags[i] === '--slots') {
        slots = flags[++i];
      } else if (flags[i].startsWith('--slots=')) {
        slots = flags[i].slice('--slots='.length);
      } else if (flags[i] === '--queue-dir') {
        queueDir = flags[++i];
      } else if (flags[i].startsWith('--queue-dir=')) {
        queueDir = flags[i].slice('--queue-dir='.length);
      } else if (flags[i] === '--quiet') {
        quiet = true;
      }
    }
    if (!label) {
      throw new Error('Missing required --label <name> for work-queue run.');
    }
    return {
      command: 'run',
      label,
      slots,
      queueDir,
      quiet,
      execCmd: execArgs[0],
      execArgs: execArgs.slice(1),
    };
  }

  throw new Error('Usage: node tools/work-queue.mjs <status | run --label <name> [--slots <N>] -- <cmd...>>');
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  if (parsed.command === 'status') {
    const status = getQueueStatus({ slots: parsed.slots, queueDir: parsed.queueDir });
    if (status.running.length === 0 && status.waiting.length === 0) {
      console.log(`work-queue: idle (0/${status.slots} slots)`);
      return;
    }
    console.log(`work-queue: ${status.running.length}/${status.slots} running, ${status.waiting.length} waiting`);
    for (const r of status.running) {
      console.log(`  running  pid=${r.pid}  ${r.label}`);
    }
    for (const w of status.waiting) {
      console.log(`  waiting  pid=${w.pid}  ${w.label}`);
    }
    return;
  }

  const exitCode = await withHeavySlot(
    parsed.label,
    () =>
      new Promise((resolve) => {
        const child = spawn(parsed.execCmd, parsed.execArgs, {
          stdio: 'inherit',
        });
        const forward = (sig) => {
          try {
            child.kill(sig);
          } catch {
            // Child already exited.
          }
        };
        process.on('SIGINT', forward);
        process.on('SIGTERM', forward);
        child.on('error', (err) => {
          console.error(err.message);
          resolve(1);
        });
        child.on('close', (code, signal) => {
          process.off('SIGINT', forward);
          process.off('SIGTERM', forward);
          if (typeof code === 'number') resolve(code);
          else resolve(signal ? 1 : 0);
        });
      }),
    { slots: parsed.slots, queueDir: parsed.queueDir, quiet: parsed.quiet },
  );
  process.exit(exitCode);
}

const isMain =
  !process.execArgv.includes('--test') &&
  !process.env.NODE_TEST_CONTEXT &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await main();
}
