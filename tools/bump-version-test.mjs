import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bumpVersion, checkVersions, isValidSemver } from './bump-version.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./bump-version.mjs', import.meta.url));

function makeFixtureRepo(cargoVersion = '0.1.0', webVersion = '0.1.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-bump-test-'));
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'server', 'Cargo.toml'),
    `[workspace]
resolver = "2"

[workspace.package]
version = "${cargoVersion}"
edition = "2024"

[workspace.dependencies]
tokio = { version = "1", features = ["full"] }
`,
    'utf8',
  );
  fs.mkdirSync(path.join(dir, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'apps', 'web', 'package.json'),
    `{
  "name": "fdbase-web",
  "private": true,
  "version": "${webVersion}"
}
`,
    'utf8',
  );
  return dir;
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
  });
}

test('isValidSemver accepts X.Y.Z and X.Y.Z-rc.N and rejects invalid formats', () => {
  assert.equal(isValidSemver('0.1.0'), true);
  assert.equal(isValidSemver('1.2.3'), true);
  assert.equal(isValidSemver('0.2.0-rc.1'), true);
  assert.equal(isValidSemver('10.20.30-rc.0'), true);

  for (const bad of ['v0.1.0', '0.1', '01.2.3', '1.2.3-alpha.1', '1.2.3-rc', '1.2.3+build', 'latest']) {
    assert.equal(isValidSemver(bad), false, `expected invalid: ${bad}`);
  }
});

test('--check passes when Cargo.toml and web/package.json versions match', () => {
  const dir = makeFixtureRepo('0.1.0', '0.1.0');
  try {
    const res = runCli(['--check', '--root', dir]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /0\.1\.0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--check fails with exit 1 and actionable fix when versions differ', () => {
  const dir = makeFixtureRepo('0.2.0', '0.1.0');
  try {
    const res = runCli(['--check', '--root', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Version mismatch/);
    assert.match(res.stderr, /node tools\/bump-version\.mjs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bump-version updates Cargo.toml [workspace.package] and web/package.json atomically', () => {
  const dir = makeFixtureRepo('0.1.0', '0.1.0');
  try {
    const res = runCli(['0.2.0-rc.1', '--root', dir]);
    assert.equal(res.status, 0);

    const check = checkVersions(dir);
    assert.equal(check.ok, true);
    assert.equal(check.version, '0.2.0-rc.1');

    // Dependency versions must remain untouched
    const cargo = fs.readFileSync(path.join(dir, 'server', 'Cargo.toml'), 'utf8');
    assert.match(cargo, /tokio = \{ version = "1"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--dry-run reports changes without modifying files', () => {
  const dir = makeFixtureRepo('0.1.0', '0.1.0');
  try {
    const res = runCli(['0.3.0', '--dry-run', '--root', dir]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /\[dry-run\]/);
    assert.equal(checkVersions(dir).version, '0.1.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects invalid SemVer targets', () => {
  const dir = makeFixtureRepo('0.1.0', '0.1.0');
  try {
    const res = runCli(['v0.2.0', '--root', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Invalid SemVer/);
    assert.throws(() => bumpVersion('0.2', { rootDir: dir }), /Invalid SemVer/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
