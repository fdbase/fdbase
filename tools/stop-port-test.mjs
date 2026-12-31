import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { findPortListeners, stopPort } from './stop-port.mjs';

const stopPortScript = fileURLToPath(new URL('./stop-port.mjs', import.meta.url));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForListener(port, expectedPid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (findPortListeners(port).includes(expectedPid)) return true;
    await delay(50);
  }
  return false;
}

test('stops a local TCP listener cleanly with --match protection and SIGTERM', async () => {
  const port = await getFreePort();
  const marker = `fdbase-stop-port-test-${port}`;
  const server = spawn(
    process.execPath,
    [
      '-e',
      `import('node:net').then(({ createServer }) => createServer().listen(${port}, '127.0.0.1'))`,
      '--',
      marker,
    ],
    { stdio: 'ignore' },
  );

  try {
    const ready = await waitForListener(port, server.pid);
    assert.equal(ready, true, `Server did not bind port ${port}`);

    // Wrong --match must NOT kill the server.
    const logs = [];
    const skippedRes = await stopPort(port, {
      match: 'unrelated-process-name',
      log: (m) => logs.push(m),
    });
    assert.equal(skippedRes.ok, true);
    assert.deepEqual(skippedRes.stopped, []);
    assert.ok(findPortListeners(port).includes(server.pid));

    // CLI with matching substring cleanly stops the server.
    const cliEnv = { ...process.env };
    delete cliEnv.NODE_TEST_CONTEXT;
    const cli = spawnSync(
      process.execPath,
      [stopPortScript, String(port), '--match', marker],
      { encoding: 'utf8', timeout: 15_000, env: cliEnv },
    );
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    assert.equal(findPortListeners(port).length, 0);

    await new Promise((resolve) => {
      if (server.exitCode !== null || server.signalCode !== null) return resolve();
      server.once('close', resolve);
    });
    assert.equal(server.signalCode, 'SIGTERM');
  } finally {
    try {
      server.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  }
});

test('escalates to SIGKILL when listener ignores SIGTERM', async () => {
  const port = await getFreePort();
  const server = spawn(
    process.execPath,
    [
      '-e',
      `process.on('SIGTERM', () => {}); import('node:net').then(({ createServer }) => createServer().listen(${port}, '127.0.0.1'))`,
    ],
    { stdio: 'ignore' },
  );

  try {
    const ready = await waitForListener(port, server.pid);
    assert.equal(ready, true, `Stubborn server did not bind port ${port}`);

    const res = await stopPort(port, { timeoutMs: 250, log: () => {} });
    assert.equal(res.ok, true);
    assert.equal(findPortListeners(port).length, 0);

    await new Promise((resolve) => {
      if (server.exitCode !== null || server.signalCode !== null) return resolve();
      server.once('close', resolve);
    });
    assert.equal(server.signalCode, 'SIGKILL');
  } finally {
    try {
      server.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  }
});

test('CLI exits 0 for an already-free port and 2 for invalid port', async () => {
  const cliEnv = { ...process.env };
  delete cliEnv.NODE_TEST_CONTEXT;
  const port = await getFreePort();
  const freeRes = spawnSync(process.execPath, [stopPortScript, String(port)], {
    encoding: 'utf8',
    env: cliEnv,
  });
  assert.equal(freeRes.status, 0);

  const badRes = spawnSync(process.execPath, [stopPortScript, 'not-a-port'], {
    encoding: 'utf8',
    env: cliEnv,
  });
  assert.equal(badRes.status, 2);
});
