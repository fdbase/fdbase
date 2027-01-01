#!/usr/bin/env node
/**
 * Variable CPU-throttling burn-in runner (10 consecutive runs across 1/1.5/2/2.5/4x).
 * Catches timing-sensitive flaky E2E or async tests before merge.
 *
 * Usage:
 *   node tools/ci-burn-in.mjs --cmd "<test-command>" [--runs 10] [--factors 1,1.5,2,2.5,4] [--no-fail-fast] [--json]
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CPU_THROTTLE_FACTORS = Object.freeze([1, 1.5, 2, 2.5, 4]);
export const DEFAULT_BURN_IN_RUNS = 10;

export function buildThrottleSchedule(runs = DEFAULT_BURN_IN_RUNS, factors = DEFAULT_CPU_THROTTLE_FACTORS) {
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error(`runs must be a positive integer, got ${runs}`);
  }
  if (!Array.isArray(factors) || factors.length === 0) {
    throw new Error('factors must be a non-empty array of positive numbers');
  }
  const schedule = [];
  for (let i = 0; i < runs; i++) {
    schedule.push(factors[i % factors.length]);
  }
  return schedule;
}

/**
 * Runs `cmd` across `runs` consecutive iterations with variable `FDBASE_CPU_THROTTLE` factors.
 */
export function runBurnIn({
  cmd,
  cwd = process.cwd(),
  runs = DEFAULT_BURN_IN_RUNS,
  factors = DEFAULT_CPU_THROTTLE_FACTORS,
  failFast = true,
  env = process.env,
} = {}) {
  if (!cmd) throw new Error('runBurnIn requires a non-empty cmd');

  const schedule = buildThrottleSchedule(runs, factors);
  const results = [];
  let passed = 0;
  let failed = 0;

  for (let i = 0; i < schedule.length; i++) {
    const throttle = schedule[i];
    const runIndex = i + 1;
    const started = performance.now();
    const res = spawnSync(cmd, {
      cwd,
      shell: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...env,
        FDBASE_CPU_THROTTLE: String(throttle),
        FDBASE_BURN_IN_RUN: `${runIndex}/${schedule.length}`,
        FDBASE_BURN_IN_INDEX: String(runIndex),
      },
    });
    const durationMs = Math.round(performance.now() - started);
    const ok = res.status === 0;
    if (ok) passed += 1;
    else failed += 1;

    results.push({
      run: runIndex,
      throttle,
      ok,
      status: res.status ?? 1,
      durationMs,
      stderr: ok ? '' : String(res.stderr || res.stdout || '').trim().slice(0, 600),
    });

    if (!ok && failFast) break;
  }

  return {
    ok: failed === 0 && passed === schedule.length,
    totalScheduled: schedule.length,
    executed: results.length,
    passed,
    failed,
    schedule,
    results,
  };
}

function main() {
  const argv = process.argv.slice(2);
  let cmd = null;
  let runs = DEFAULT_BURN_IN_RUNS;
  let factors = [...DEFAULT_CPU_THROTTLE_FACTORS];
  let failFast = true;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cmd') cmd = argv[++i];
    else if (argv[i] === '--runs') runs = Number(argv[++i]);
    else if (argv[i] === '--factors') {
      factors = argv[++i]
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((v) => Number.isFinite(v) && v > 0);
    } else if (argv[i] === '--no-fail-fast') failFast = false;
    else if (argv[i] === '--json') json = true;
  }

  if (!cmd) {
    console.error(
      'Usage: node tools/ci-burn-in.mjs --cmd "<command>" [--runs 10] [--factors 1,1.5,2,2.5,4] [--no-fail-fast] [--json]',
    );
    process.exit(2);
  }

  const summary = runBurnIn({ cmd, cwd: process.cwd(), runs, factors, failFast });
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `[ci-burn-in] ${summary.ok ? 'PASS' : 'FAIL'}: ${summary.passed}/${summary.totalScheduled} passed (factors: ${factors.join('/')}x)`,
    );
    for (const r of summary.results.filter((item) => !item.ok)) {
      console.error(`  run #${r.run} (${r.throttle}x) failed (exit ${r.status}): ${r.stderr}`);
    }
  }
  if (!summary.ok) process.exit(1);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;
if (isMain) main();
