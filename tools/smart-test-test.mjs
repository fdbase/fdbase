import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  discoverScriptTests,
  discoverToolTests,
  isHeavyGate,
  parseCliArgs,
  planGates,
  runSmartTest,
} from './smart-test.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-smart-test-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('docs-only changes run only repo-lint and skip Rust, Plugins, Apps, and Site builds', () => {
  const gates = planGates([
    'AGENTS.md',
    'server/crates/AGENTS.md',
    'apps/web/AGENTS.md',
    'plugins/AGENTS.md',
    'ROADMAP.md',
    'docs/design/visual-language.md',
  ]);
  assert.deepEqual(
    gates.map((g) => g.name),
    ['repo-lint'],
  );
});

test('tools changes run repo-lint and node --test on tools/*-test.mjs', () => {
  const gates = planGates(['tools/repo-lint.mjs'], {
    toolTestFiles: ['tools/repo-lint-test.mjs', 'tools/run-gate-test.mjs'],
  });
  assert.deepEqual(
    gates.map((g) => g.name),
    ['repo-lint', 'test-tools'],
  );
  assert.deepEqual(gates[1].args, [
    '--test',
    'tools/repo-lint-test.mjs',
    'tools/run-gate-test.mjs',
  ]);
});

test('web changes run repo-lint plus apps/web typecheck, lint, vitest, and build without cargo', () => {
  const gates = planGates(['apps/web/src/views/ChatCanvas.tsx']);
  assert.deepEqual(
    gates.map((g) => g.name),
    ['repo-lint', 'web-typecheck', 'web-lint', 'web-test', 'web-build'],
  );
  assert.deepEqual(gates[1].args, ['--dir', 'apps/web', 'typecheck']);
  assert.deepEqual(gates[3].args, ['--dir', 'apps/web', 'exec', 'vitest', 'run']);
});

test('leaf server crate change runs scoped cargo fmt, clippy -p <pkg>, and test -p <pkg> in server/', () => {
  const gates = planGates([
    'server/crates/fdbase-mod-kb/src/lib.rs',
    'server/crates/fdbase-mod-tables/src/api.rs',
  ]);
  assert.deepEqual(
    gates.map((g) => g.name),
    [
      'repo-lint',
      'cargo-fmt',
      'cargo-clippy-fdbase-mod-kb',
      'cargo-test-fdbase-mod-kb',
      'cargo-clippy-fdbase-mod-tables',
      'cargo-test-fdbase-mod-tables',
    ],
  );
  assert.equal(gates[1].cwd, 'server');
  assert.equal(gates[2].cwd, 'server');
  assert.deepEqual(gates[2].args, [
    'clippy',
    '-p',
    'fdbase-mod-kb',
    '--all-targets',
    '--',
    '-D',
    'warnings',
  ]);
});

test('shared server crate, server/Cargo.toml, migrations, or bins changes trigger full server workspace gates', () => {
  for (const trigger of [
    'server/Cargo.toml',
    'server/crates/fdbase-proto/src/lib.rs',
    'server/crates/fdbase-platform/src/db.rs',
    'server/crates/fdbase-core/src/auth.rs',
    'server/migrations/0008_plugins.sql',
    'server/bins/fdbased/src/main.rs',
  ]) {
    const gates = planGates([trigger, 'server/crates/fdbase-mod-kb/src/lib.rs']);
    assert.deepEqual(
      gates.map((g) => g.name),
      ['repo-lint', 'cargo-fmt', 'cargo-clippy-workspace', 'cargo-test-workspace'],
      `Expected workspace gates for ${trigger}`,
    );
    assert.equal(gates[1].cwd, 'server');
  }
});

test('monorepo subprojects (plugins, desktop, ios, site, scripts) route to scoped gates', () => {
  const pluginGates = planGates(['plugins/crates/fdbase-plugin-sdk/src/lib.rs']);
  assert.deepEqual(
    pluginGates.map((g) => g.name),
    ['repo-lint', 'plugins-fmt', 'plugins-clippy', 'plugins-test', 'plugins-registry-test'],
  );
  assert.equal(pluginGates[1].cwd, 'plugins');
  assert.deepEqual(pluginGates[4], {
    name: 'plugins-registry-test',
    cmd: 'python3',
    args: ['-m', 'unittest', 'discover', '-s', 'plugins/registry/scripts'],
  });

  assert.deepEqual(
    planGates(['apps/NSH/src/main.tsx']).map((g) => g.name),
    ['repo-lint', 'desktop-fast'],
  );
  const iosGates = planGates(['apps/ios/Sources/FDBaseKit/Client.swift']);
  assert.deepEqual(
    iosGates.map((g) => g.name),
    ['repo-lint', 'ios-fast', 'ios-constitution', 'ios-openapi-parity'],
  );
  assert.deepEqual(iosGates[2].args, ['apps/ios/scripts/check-ios-constitution.py']);
  assert.deepEqual(iosGates[3].args, ['apps/ios/scripts/check-ios-openapi-parity.py']);
  assert.deepEqual(
    planGates(['site/src/App.tsx']).map((g) => g.name),
    ['repo-lint', 'site-fast'],
  );
  const scriptsRoot = path.join(tmpDir, 'scripts-repo');
  fs.mkdirSync(path.join(scriptsRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(scriptsRoot, 'scripts', 'seed-demo.test.mjs'), '');
  const discoveredScripts = discoverScriptTests(scriptsRoot);
  assert.deepEqual(discoveredScripts, ['scripts/seed-demo.test.mjs']);
  const scriptGates = planGates(['scripts/seed-demo.mjs'], { scriptTestFiles: discoveredScripts });
  assert.deepEqual(
    scriptGates.map((g) => g.name),
    ['repo-lint', 'scripts-test'],
  );
  assert.deepEqual(scriptGates[1].args, ['--test', 'scripts/seed-demo.test.mjs']);

  for (const trigger of ['docs/openapi.json', 'packages/api-client/src/index.ts']) {
    const apiGates = planGates([trigger]);
    assert.deepEqual(
      apiGates.map((g) => g.name),
      ['repo-lint', 'api-client-check'],
    );
    assert.deepEqual(apiGates[1].args, ['tools/generate-api-client.mjs', '--check']);
  }
});

test('discoverToolTests finds tools/*-test.mjs, tools/hooks/*-test.mjs, and tools/*-test.py', () => {
  const root = path.join(tmpDir, 'discover-repo');
  fs.mkdirSync(path.join(root, 'tools', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools', 'alpha-test.mjs'), '');
  fs.writeFileSync(path.join(root, 'tools', 'seed-worktree-test.py'), '');
  fs.writeFileSync(path.join(root, 'tools', 'hooks', 'guard-test.mjs'), '');
  fs.writeFileSync(path.join(root, 'tools', 'helper.mjs'), '');

  const discovered = discoverToolTests(root);
  assert.deepEqual(discovered, [
    'tools/alpha-test.mjs',
    'tools/hooks/guard-test.mjs',
    'tools/seed-worktree-test.py',
  ]);

  const gates = planGates(['tools/helper.mjs'], { toolTestFiles: discovered });
  assert.deepEqual(
    gates.map((g) => g.name),
    ['repo-lint', 'test-tools', 'test-tools-py'],
  );
  assert.deepEqual(gates[1].args, [
    '--test',
    'tools/alpha-test.mjs',
    'tools/hooks/guard-test.mjs',
  ]);
  assert.deepEqual(gates[2], {
    name: 'test-tools-py',
    cmd: 'python3',
    args: ['tools/seed-worktree-test.py'],
  });
});

test('isHeavyGate and CLI flags --no-cache / --no-queue work as expected', () => {
  assert.equal(isHeavyGate('cargo-clippy-workspace'), true);
  assert.equal(isHeavyGate('cargo-test-fdbase-mod-kb'), true);
  assert.equal(isHeavyGate('plugins-clippy'), true);
  assert.equal(isHeavyGate('plugins-test'), true);
  assert.equal(isHeavyGate('web-build'), true);
  assert.equal(isHeavyGate('desktop-fast'), true);
  assert.equal(isHeavyGate('ios-fast'), true);
  assert.equal(isHeavyGate('site-fast'), true);
  assert.equal(isHeavyGate('repo-lint'), false);
  assert.equal(isHeavyGate('cargo-fmt'), false);

  const parsed = parseCliArgs(['--files', 'a.rs,b.rs', '--no-cache', '--no-queue', '--dry-run']);
  assert.deepEqual(parsed, {
    files: ['a.rs', 'b.rs'],
    dryRun: true,
    noCache: true,
    noQueue: true,
  });
});

test('stamp cache hits when unchanged, invalidates on file change, and bypasses with --no-cache', async () => {
  const root = path.join(tmpDir, 'stamp-repo');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const docFile = path.join(root, 'docs', 'note.md');
  fs.writeFileSync(docFile, 'v1\n', 'utf8');
  const stampPath = path.join(tmpDir, 'stamp.json');

  let runs = 0;
  const fakeGateRunner = async ({ name }) => {
    runs += 1;
    return { exitCode: 0, summary: `[PASS] ${name} (1ms)`, tailLines: [], logPath: null };
  };

  // First run executes gates and writes pass stamp.
  const out1 = [];
  const res1 = await runSmartTest({
    rootDir: root,
    files: ['docs/note.md'],
    stampPath,
    noQueue: true,
    gateRunner: fakeGateRunner,
    stdout: (line) => out1.push(line),
  });
  assert.equal(res1.exitCode, 0);
  assert.equal(res1.cached, false);
  assert.equal(runs, 1);

  // Second run with unchanged file hits stamp cache and skips execution.
  const out2 = [];
  const res2 = await runSmartTest({
    rootDir: root,
    files: ['docs/note.md'],
    stampPath,
    noQueue: true,
    gateRunner: fakeGateRunner,
    stdout: (line) => out2.push(line),
  });
  assert.equal(res2.exitCode, 0);
  assert.equal(res2.cached, true);
  assert.equal(runs, 1);
  assert.match(out2[0], /^\[CACHE\] smart-test: unchanged/);

  // --no-cache forces execution even when file is unchanged.
  const res3 = await runSmartTest({
    rootDir: root,
    files: ['docs/note.md'],
    stampPath,
    noCache: true,
    noQueue: true,
    gateRunner: fakeGateRunner,
    stdout: () => {},
  });
  assert.equal(res3.exitCode, 0);
  assert.equal(res3.cached, false);
  assert.equal(runs, 2);

  // Modifying the file invalidates the stamp and triggers a re-run.
  fs.writeFileSync(docFile, 'v2\n', 'utf8');
  const res4 = await runSmartTest({
    rootDir: root,
    files: ['docs/note.md'],
    stampPath,
    noQueue: true,
    gateRunner: fakeGateRunner,
    stdout: () => {},
  });
  assert.equal(res4.exitCode, 0);
  assert.equal(res4.cached, false);
  assert.equal(runs, 3);
});
