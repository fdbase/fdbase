import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_BURN_IN_RUNS,
  DEFAULT_CPU_THROTTLE_FACTORS,
  buildThrottleSchedule,
  runBurnIn,
} from './ci-burn-in.mjs';

test('buildThrottleSchedule cycles 1/1.5/2/2.5/4x across 10 consecutive runs', () => {
  const sched = buildThrottleSchedule(DEFAULT_BURN_IN_RUNS, DEFAULT_CPU_THROTTLE_FACTORS);
  assert.deepEqual(sched, [1, 1.5, 2, 2.5, 4, 1, 1.5, 2, 2.5, 4]);
});

test('runBurnIn passes 10/10 with variable CPU throttle env vars and fails immediately on a flaky run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-burnin-test-'));
  const logFile = path.join(dir, 'throttles.log');
  try {
    const okCmd =
      "node -e \"const fs=require('fs'); fs.appendFileSync(process.env.FDBASE_TEST_LOG_FILE, process.env.FDBASE_CPU_THROTTLE + '\\n');\"";
    const okRes = runBurnIn({
      cmd: okCmd,
      cwd: dir,
      runs: 10,
      env: { ...process.env, FDBASE_TEST_LOG_FILE: logFile },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.passed, 10);
    assert.equal(okRes.failed, 0);

    const recorded = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map(Number);
    assert.deepEqual(recorded, [1, 1.5, 2, 2.5, 4, 1, 1.5, 2, 2.5, 4]);

    // Flaky command that fails on run #4 (2.5x throttle)
    const flakyCmd = 'node -e "if (Number(process.env.FDBASE_BURN_IN_INDEX) === 4) process.exit(1);"';
    const failRes = runBurnIn({ cmd: flakyCmd, cwd: dir, runs: 10, failFast: true });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.executed, 4);
    assert.equal(failRes.passed, 3);
    assert.equal(failRes.failed, 1);
    assert.equal(failRes.results[3].throttle, 2.5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
