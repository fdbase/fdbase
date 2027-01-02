import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bumpVersion, checkVersions, isValidSemver } from './bump-version.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./bump-version.mjs', import.meta.url));

function makeFixtureRepo({
  cargoVersion = '1.0.0',
  webVersion = '1.0.0',
  nshCargoVersion = '1.0.0',
  nshVersionFile = '1.0.0\n',
  nshJsonVersion = '1.0.0',
} = {}) {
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

  fs.mkdirSync(path.join(dir, 'apps', 'NSH'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'apps', 'NSH', 'Cargo.toml'),
    `[workspace]
resolver = "2"

[workspace.package]
version = "${nshCargoVersion}"
edition = "2024"

[workspace.dependencies]
nsh-core = "0.12.0"
tokio = { version = "1.44" }
`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'apps', 'NSH', 'VERSION'), nshVersionFile, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'apps', 'NSH', 'nsh.json'),
    `{
  "name": "FDBase",
  "id": "com.fdbase.desktop",
  "version": "${nshJsonVersion}",
  "build": 1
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

  for (const bad of ['v0.1.0', '0.1', '01.2.3', '1.2.3-alpha.1', '1.2.3-rc', '1.2.3+build', 'latest', '']) {
    assert.equal(isValidSemver(bad), false, `expected invalid: ${bad}`);
  }
});

test('--check passes when all 5 monorepo version files match', () => {
  const dir = makeFixtureRepo({
    cargoVersion: '1.0.0',
    webVersion: '1.0.0',
    nshCargoVersion: '1.0.0',
    nshVersionFile: '1.0.0\n',
    nshJsonVersion: '1.0.0',
  });
  try {
    const res = runCli(['--check', '--root', dir]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /1\.0\.0/);

    const check = checkVersions(dir);
    assert.equal(check.ok, true);
    assert.equal(check.version, '1.0.0');
    assert.deepEqual(check.versions, {
      'server/Cargo.toml': '1.0.0',
      'apps/web/package.json': '1.0.0',
      'apps/NSH/Cargo.toml': '1.0.0',
      'apps/NSH/VERSION': '1.0.0',
      'apps/NSH/nsh.json': '1.0.0',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--check fails with exit 1 and actionable fix when any of the 5 files drifts', () => {
  const driftCases = [
    { name: 'apps/web/package.json', overrides: { webVersion: '0.9.0' } },
    { name: 'apps/NSH/Cargo.toml', overrides: { nshCargoVersion: '0.3.0' } },
    { name: 'apps/NSH/VERSION', overrides: { nshVersionFile: '0.3.0\n' } },
    { name: 'apps/NSH/nsh.json', overrides: { nshJsonVersion: '0.3.0' } },
  ];

  for (const tc of driftCases) {
    const dir = makeFixtureRepo(tc.overrides);
    try {
      const res = runCli(['--check', '--root', dir]);
      assert.equal(res.status, 1, `expected exit 1 when ${tc.name} drifts`);
      assert.match(res.stderr, /Version mismatch/);
      assert.match(res.stderr, /node tools\/bump-version\.mjs 1\.0\.0/);
      assert.ok(res.stderr.includes(tc.name), `stderr should name ${tc.name}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('--check fails when apps/NSH/VERSION is blank or invalid SemVer', () => {
  const dir = makeFixtureRepo({ nshVersionFile: '  \n' });
  try {
    const res = runCli(['--check', '--root', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Invalid SemVer in apps\/NSH\/VERSION/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bump-version updates all 5 monorepo files atomically while preserving dependencies and JSON fields', () => {
  const dir = makeFixtureRepo({
    cargoVersion: '1.0.0',
    webVersion: '1.0.0',
    nshCargoVersion: '0.3.0',
    nshVersionFile: '0.3.0\n',
    nshJsonVersion: '1.0.0',
  });
  try {
    const res = runCli(['1.1.0-rc.1', '--root', dir]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /server\/Cargo\.toml: 1\.0\.0 -> 1\.1\.0-rc\.1/);
    assert.match(res.stdout, /apps\/web\/package\.json: 1\.0\.0 -> 1\.1\.0-rc\.1/);
    assert.match(res.stdout, /apps\/NSH\/Cargo\.toml: 0\.3\.0 -> 1\.1\.0-rc\.1/);
    assert.match(res.stdout, /apps\/NSH\/VERSION: 0\.3\.0 -> 1\.1\.0-rc\.1/);
    assert.match(res.stdout, /apps\/NSH\/nsh\.json: 1\.0\.0 -> 1\.1\.0-rc\.1/);

    const check = checkVersions(dir);
    assert.equal(check.ok, true);
    assert.equal(check.version, '1.1.0-rc.1');

    // Dependency versions must remain untouched in both Cargo.toml files
    const serverCargo = fs.readFileSync(path.join(dir, 'server', 'Cargo.toml'), 'utf8');
    assert.match(serverCargo, /tokio = \{ version = "1"/);

    const nshCargo = fs.readFileSync(path.join(dir, 'apps', 'NSH', 'Cargo.toml'), 'utf8');
    assert.match(nshCargo, /nsh-core = "0\.12\.0"/);
    assert.match(nshCargo, /tokio = \{ version = "1\.44" \}/);

    // VERSION file must be plain trimmed version + single trailing newline
    const nshVersionText = fs.readFileSync(path.join(dir, 'apps', 'NSH', 'VERSION'), 'utf8');
    assert.equal(nshVersionText, '1.1.0-rc.1\n');

    // nsh.json must remain valid JSON with other keys preserved
    const nshJson = JSON.parse(fs.readFileSync(path.join(dir, 'apps', 'NSH', 'nsh.json'), 'utf8'));
    assert.equal(nshJson.version, '1.1.0-rc.1');
    assert.equal(nshJson.id, 'com.fdbase.desktop');
    assert.equal(nshJson.build, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--dry-run reports all 5 changes without modifying any files', () => {
  const dir = makeFixtureRepo({
    cargoVersion: '1.0.0',
    webVersion: '1.0.0',
    nshCargoVersion: '1.0.0',
    nshVersionFile: '1.0.0\n',
    nshJsonVersion: '1.0.0',
  });
  try {
    const res = runCli(['1.2.0', '--dry-run', '--root', dir]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /\[dry-run\] server\/Cargo\.toml/);
    assert.match(res.stdout, /\[dry-run\] apps\/web\/package\.json/);
    assert.match(res.stdout, /\[dry-run\] apps\/NSH\/Cargo\.toml/);
    assert.match(res.stdout, /\[dry-run\] apps\/NSH\/VERSION/);
    assert.match(res.stdout, /\[dry-run\] apps\/NSH\/nsh\.json/);
    assert.equal(checkVersions(dir).version, '1.0.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects invalid SemVer targets without modifying files', () => {
  const dir = makeFixtureRepo();
  try {
    const res = runCli(['v1.2.0', '--root', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Invalid SemVer/);
    assert.throws(() => bumpVersion('1.2', { rootDir: dir }), /Invalid SemVer/);
    assert.equal(checkVersions(dir).version, '1.0.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
