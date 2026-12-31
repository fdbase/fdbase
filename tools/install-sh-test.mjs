// End-to-end sandbox tests for deploy/install.sh using Node built-in node:test (zero external deps).
// Run: node --test tools/install-sh-test.mjs

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), '../deploy/install.sh');

function hostOs() {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'linux') return 'linux';
  throw new Error(`Unsupported test platform: ${process.platform}`);
}

function hostArch() {
  if (process.arch === 'arm64') return 'arm64';
  if (process.arch === 'x64') return 'amd64';
  throw new Error(`Unsupported test arch: ${process.arch}`);
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Builds a tarball containing a stub `fdbased` executable (and `fdbase-cli`) in a temp dir
 * and returns `{ assetName, tarballBytes, sha256Text }`.
 */
function buildMockReleaseTarball(workDir, version, { extraScript = '' } = {}) {
  const osName = hostOs();
  const archName = hostArch();
  const assetName = `fdbase-v${version}-${osName}-${archName}.tar.gz`;
  const stageDir = join(workDir, `stage-${version}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(stageDir, { recursive: true });

  const fdbasedScript = `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  --version|version)
    echo "fdbased ${version}"
    ;;
  serve)
    ${extraScript || 'sleep 60'}
    ;;
  *)
    echo "fdbased ${version}"
    ;;
esac
`;
  const cliScript = `#!/usr/bin/env bash
echo "fdbase-cli ${version}"
`;

  writeFileSync(join(stageDir, 'fdbased'), fdbasedScript, { mode: 0o755 });
  writeFileSync(join(stageDir, 'fdbase-cli'), cliScript, { mode: 0o755 });

  const tarballPath = join(workDir, assetName);
  execFileSync('tar', ['-czf', tarballPath, '-C', stageDir, 'fdbased', 'fdbase-cli']);
  const tarballBytes = readFileSync(tarballPath);
  const digest = sha256Hex(tarballBytes);
  return {
    assetName,
    tarballBytes,
    digest,
    sha256Text: `${digest}  ${assetName}\n`,
  };
}

/**
 * Starts a local ephemeral HTTP server bound to 127.0.0.1:0 serving a map of route -> Buffer/string.
 */
async function startReleaseServer(routes) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (!Object.prototype.hasOwnProperty.call(routes, pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const payload = routes[pathname];
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    res.writeHead(200, {
      'content-type': pathname.endsWith('.sha256') ? 'text/plain' : 'application/gzip',
      'content-length': String(buf.length),
    });
    res.end(buf);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

function runInstaller({ baseUrl, version, binDir, homeDir }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'bash',
      [SCRIPT_PATH, '--base-url', baseUrl, '--version', version, '--bin-dir', binDir, '--no-service'],
      {
        env: {
          PATH: process.env.PATH,
          HOME: homeDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test('(a) clean install downloads, verifies SHA-256, installs binaries, and verifies version', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'fdbase-install-clean-'));
  const binDir = join(sandbox, 'bin');
  const artifact = buildMockReleaseTarball(sandbox, '0.1.0');
  const server = await startReleaseServer({
    [`/v0.1.0/${artifact.assetName}`]: artifact.tarballBytes,
    [`/v0.1.0/${artifact.assetName}.sha256`]: artifact.sha256Text,
  });

  try {
    const res = await runInstaller({
      baseUrl: server.baseUrl,
      version: '0.1.0',
      binDir,
      homeDir: sandbox,
    });
    assert.equal(res.status, 0, `installer failed: ${res.stderr}`);
    assert.match(res.stdout, /Verified SHA-256/);
    assert.match(res.stdout, /Installed fdbased 0\.1\.0/);

    const installed = join(binDir, 'fdbased');
    assert.ok(existsSync(installed), 'fdbased binary should exist');
    assert.ok(existsSync(join(binDir, 'fdbase-cli')), 'fdbase-cli binary should exist');

    const mode = statSync(installed).mode & 0o777;
    assert.equal(mode, 0o755, 'installed binary must have 0755 permissions');

    const verOut = execFileSync(installed, ['version'], { encoding: 'utf8' }).trim();
    assert.equal(verOut, 'fdbased 0.1.0');

    const leftoverTmp = readdirSync(binDir).filter((name) => name.includes('.new.'));
    assert.deepEqual(leftoverTmp, [], 'no staged .new.* temporary files should remain');
  } finally {
    await server.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('(b) atomic hot-replace succeeds while an existing dummy process is actively running', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'fdbase-install-hotreplace-'));
  const binDir = join(sandbox, 'bin');
  const readyFile = join(sandbox, 'daemon.ready');

  const v1 = buildMockReleaseTarball(sandbox, '0.1.0', {
    extraScript: `echo "$$" > "${readyFile}"; exec sleep 60`,
  });
  const v2 = buildMockReleaseTarball(sandbox, '0.2.0');

  const server = await startReleaseServer({
    [`/v0.1.0/${v1.assetName}`]: v1.tarballBytes,
    [`/v0.1.0/${v1.assetName}.sha256`]: v1.sha256Text,
    [`/v0.2.0/${v2.assetName}`]: v2.tarballBytes,
    [`/v0.2.0/${v2.assetName}.sha256`]: v2.sha256Text,
  });

  let runningDaemon = null;
  try {
    // 1. Install v0.1.0 cleanly.
    const installV1 = await runInstaller({
      baseUrl: server.baseUrl,
      version: '0.1.0',
      binDir,
      homeDir: sandbox,
    });
    assert.equal(installV1.status, 0, installV1.stderr);

    const binPath = join(binDir, 'fdbased');
    const inodeV1 = statSync(binPath).ino;

    // 2. Start dummy v0.1.0 process and confirm it is actively running.
    runningDaemon = spawn(binPath, ['serve'], { stdio: 'ignore' });
    await waitForFile(readyFile);
    assert.equal(runningDaemon.exitCode, null, 'v0.1.0 dummy daemon must be running');

    // 3. Hot-replace to v0.2.0 while v0.1.0 process is still executing.
    const installV2 = await runInstaller({
      baseUrl: server.baseUrl,
      version: '0.2.0',
      binDir,
      homeDir: sandbox,
    });
    assert.equal(installV2.status, 0, `hot-replace failed: ${installV2.stderr}`);
    assert.match(installV2.stdout, /Installed fdbased 0\.2\.0/);

    // 4. Verify old process is still alive (not killed/ETXTBSY) AND on-disk binary was atomically swapped.
    assert.equal(runningDaemon.exitCode, null, 'running v0.1.0 process must remain uninterrupted');
    const inodeV2 = statSync(binPath).ino;
    assert.notEqual(inodeV2, inodeV1, 'atomic rename(2) replacement must swap inode');

    const newVerOut = execFileSync(binPath, ['version'], { encoding: 'utf8' }).trim();
    assert.equal(newVerOut, 'fdbased 0.2.0');

    const leftoverTmp = readdirSync(binDir).filter((name) => name.includes('.new.'));
    assert.deepEqual(leftoverTmp, [], 'no staged .new.* temporary files should remain');
  } finally {
    if (runningDaemon && runningDaemon.exitCode === null) {
      runningDaemon.kill('SIGKILL');
      await new Promise((resolve) => runningDaemon.once('close', resolve));
    }
    await server.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('(c) 1-byte .sha256 tamper is rejected with non-zero exit leaving existing binary untouched', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'fdbase-install-tamper-'));
  const binDir = join(sandbox, 'bin');

  const v1 = buildMockReleaseTarball(sandbox, '0.1.0');
  const v2 = buildMockReleaseTarball(sandbox, '0.2.0');

  // Flip exactly 1 hex nibble in the .sha256 checksum sidecar.
  const firstChar = v2.digest[0];
  const flippedChar = firstChar === '0' ? '1' : '0';
  const tamperedDigest = `${flippedChar}${v2.digest.slice(1)}`;
  assert.notEqual(tamperedDigest, v2.digest);
  const tamperedSha256Text = `${tamperedDigest}  ${v2.assetName}\n`;

  const server = await startReleaseServer({
    [`/v0.1.0/${v1.assetName}`]: v1.tarballBytes,
    [`/v0.1.0/${v1.assetName}.sha256`]: v1.sha256Text,
    [`/v0.2.0/${v2.assetName}`]: v2.tarballBytes,
    [`/v0.2.0/${v2.assetName}.sha256`]: tamperedSha256Text,
  });

  try {
    // 1. Pre-install v0.1.0.
    const installV1 = await runInstaller({
      baseUrl: server.baseUrl,
      version: '0.1.0',
      binDir,
      homeDir: sandbox,
    });
    assert.equal(installV1.status, 0, installV1.stderr);

    const binPath = join(binDir, 'fdbased');
    const beforeBytes = readFileSync(binPath);
    const beforeInode = statSync(binPath).ino;
    const beforeSha = sha256Hex(beforeBytes);

    // 2. Attempt upgrade to tampered v0.2.0 — must fail closed!
    const tamperedRun = await runInstaller({
      baseUrl: server.baseUrl,
      version: '0.2.0',
      binDir,
      homeDir: sandbox,
    });
    assert.notEqual(tamperedRun.status, 0, 'tampered .sha256 must exit non-zero');
    assert.match(tamperedRun.stderr, /SHA-256 checksum mismatch/i);

    // 3. Existing v0.1.0 binary must be byte-for-byte & inode-for-inode untouched.
    const afterBytes = readFileSync(binPath);
    assert.equal(sha256Hex(afterBytes), beforeSha, 'existing binary digest must be unchanged');
    assert.equal(statSync(binPath).ino, beforeInode, 'existing binary inode must be unchanged');
    assert.equal(execFileSync(binPath, ['version'], { encoding: 'utf8' }).trim(), 'fdbased 0.1.0');

    const leftoverTmp = readdirSync(binDir).filter((name) => name.includes('.new.'));
    assert.deepEqual(leftoverTmp, [], 'failed checksum must not leave staged .new.* files');
  } finally {
    await server.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});
