import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { getQueueStatus, heavySlots, withHeavySlot } from './work-queue.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-work-queue-test-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const workQueuePath = fileURLToPath(new URL('./work-queue.mjs', import.meta.url));

test('heavySlots respects explicit slots, FDBASE_HEAVY_JOBS env, and defaults to 2', () => {
  assert.equal(heavySlots({ env: {} }), 2);
  assert.equal(heavySlots({ env: { FDBASE_HEAVY_JOBS: '4' } }), 4);
  assert.equal(heavySlots({ slots: 3, env: { FDBASE_HEAVY_JOBS: '1' } }), 3);
});

test('limits 4 concurrent cross-process jobs to at most 2 running at once', async () => {
  const queueDir = path.join(tmpDir, 'q-concurrency');
  const logFile = path.join(tmpDir, 'events.jsonl');
  const workerScript = path.join(tmpDir, 'worker.mjs');

  fs.writeFileSync(
    workerScript,
    `import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { withHeavySlot } from ${JSON.stringify(workQueuePath)};
const [queueDir, logFile, label] = process.argv.slice(2);
await withHeavySlot(label, async () => {
  fs.appendFileSync(logFile, JSON.stringify({ event: 'start', label, pid: process.pid }) + '\\n');
  await delay(250);
  fs.appendFileSync(logFile, JSON.stringify({ event: 'end', label, pid: process.pid }) + '\\n');
}, { queueDir, slots: 2, pollMs: 25, quiet: true });
`,
    'utf8',
  );

  const codes = await Promise.all(
    ['job-1', 'job-2', 'job-3', 'job-4'].map(
      (label) =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, [workerScript, queueDir, logFile, label], {
            stdio: 'inherit',
          });
          child.once('close', resolve);
        }),
    ),
  );

  assert.deepEqual(codes, [0, 0, 0, 0]);

  const events = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.length, 8);

  let active = 0;
  let maxActive = 0;
  for (const ev of events) {
    if (ev.event === 'start') {
      active += 1;
      maxActive = Math.max(maxActive, active);
    } else {
      active -= 1;
    }
    assert.ok(active <= 2, `Expected at most 2 concurrent jobs, observed ${active}`);
  }
  assert.equal(active, 0);
  assert.equal(maxActive, 2);

  const status = getQueueStatus({ queueDir, slots: 2 });
  assert.equal(status.running.length, 0);
  assert.equal(status.waiting.length, 0);
});

test('reclaims slot automatically when holder process is killed with SIGKILL', async () => {
  const queueDir = path.join(tmpDir, 'q-sigkill');
  const holderScript = path.join(tmpDir, 'holder.mjs');

  fs.writeFileSync(
    holderScript,
    `import { acquireHeavySlot } from ${JSON.stringify(workQueuePath)};
const [queueDir] = process.argv.slice(2);
await acquireHeavySlot('doomed-holder', { queueDir, slots: 1, pollMs: 25, quiet: true });
console.log('LOCKED');
setInterval(() => {}, 10_000);
`,
    'utf8',
  );

  const holder = spawn(process.execPath, [holderScript, queueDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Holder timed out acquiring slot')), 5000);
    let out = '';
    holder.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes('LOCKED')) {
        clearTimeout(timer);
        resolve();
      }
    });
    holder.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Holder exited early with code ${code}`));
    });
  });

  assert.equal(getQueueStatus({ queueDir, slots: 1 }).running.length, 1);

  // Simulate abrupt crash with SIGKILL (kill -9) so finally/cleanup cannot run.
  holder.kill('SIGKILL');
  await new Promise((resolve) => holder.once('close', resolve));

  // Next job must immediately reclaim the dead PID slot without deadlocking.
  let ran = false;
  await withHeavySlot(
    'after-sigkill',
    async () => {
      ran = true;
    },
    { queueDir, slots: 1, pollMs: 25, quiet: true, signal: AbortSignal.timeout(3000) },
  );
  assert.equal(ran, true);

  const afterStatus = getQueueStatus({ queueDir, slots: 1 });
  assert.equal(afterStatus.running.length, 0);
  assert.equal(afterStatus.waiting.length, 0);
});

test('CLI run and status subcommands work with zero warnings', () => {
  const cliEnv = { ...process.env };
  delete cliEnv.NODE_TEST_CONTEXT;
  const queueDir = path.join(tmpDir, 'q-cli');
  const runRes = spawnSync(
    process.execPath,
    [
      workQueuePath,
      'run',
      '--label',
      'cli-echo',
      '--slots',
      '2',
      '--queue-dir',
      queueDir,
      '--',
      process.execPath,
      '-e',
      'console.log("hello-from-queue")',
    ],
    { encoding: 'utf8', env: cliEnv },
  );
  assert.equal(runRes.status, 0);
  assert.match(runRes.stdout, /hello-from-queue/);
  assert.doesNotMatch(runRes.stderr, /ExperimentalWarning/);

  const statusRes = spawnSync(
    process.execPath,
    [workQueuePath, 'status', '--slots', '2', '--queue-dir', queueDir],
    { encoding: 'utf8', env: cliEnv },
  );
  assert.equal(statusRes.status, 0);
  assert.match(statusRes.stdout, /idle \(0\/2 slots\)/);
  assert.doesNotMatch(statusRes.stderr, /ExperimentalWarning/);
});
