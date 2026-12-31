import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkEditPath } from './edit-guard.mjs';

const HOOK_PATH = fileURLToPath(new URL('./edit-guard.mjs', import.meta.url));

function runWithStdin(payload) {
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
}

function runWithArgs(args) {
  return spawnSync(process.execPath, [HOOK_PATH, ...args], {
    encoding: 'utf8',
  });
}

test('checkEditPath blocks generated and lock files with actionable fixes', () => {
  const openapi = checkEditPath('docs/openapi.json');
  assert.equal(openapi.blocked, true);
  assert.match(openapi.message, /make openapi/);

  const openapiAbs = checkEditPath('/workspace/fdbase/docs/openapi.json');
  assert.equal(openapiAbs.blocked, true);

  const cargoLock = checkEditPath('Cargo.lock');
  assert.equal(cargoLock.blocked, true);
  assert.match(cargoLock.message, /cargo update|cargo check/);

  const pnpmLock = checkEditPath('apps/web/pnpm-lock.yaml');
  assert.equal(pnpmLock.blocked, true);
  assert.match(pnpmLock.message, /pnpm --dir apps\/web install/);

  const npmLock = checkEditPath('web/package-lock.json');
  assert.equal(npmLock.blocked, true);
  assert.match(npmLock.message, /package-lock\.json/);

  const winPath = checkEditPath('C:\\repo\\docs\\openapi.json');
  assert.equal(winPath.blocked, true);
});

test('checkEditPath allows regular source, config, and doc files', () => {
  for (const allowed of [
    'Cargo.toml',
    'web/package.json',
    'docs/README.md',
    'crates/fdbase-server/src/routes/kb.rs',
    'tools/repo-lint.mjs',
    '',
  ]) {
    assert.equal(checkEditPath(allowed).blocked, false, `expected allowed: ${allowed}`);
  }
});

test('edit-guard CLI supports PreToolUse stdin JSON (file_path and path)', () => {
  const r1 = runWithStdin({
    tool_name: 'Edit',
    tool_input: { file_path: '/repo/docs/openapi.json' },
  });
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /make openapi/);

  const r2 = runWithStdin({
    tool_name: 'Write',
    tool_input: { path: 'apps/web/pnpm-lock.yaml' },
  });
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /pnpm --dir apps\/web install/);

  const ok = runWithStdin({
    tool_name: 'Edit',
    tool_input: { file_path: 'crates/fdbase-core/src/lib.rs' },
  });
  assert.equal(ok.status, 0);
});

test('edit-guard CLI supports --path argument', () => {
  const blocked = runWithArgs(['--path', 'Cargo.lock']);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /cargo update|cargo check/);

  const blockedEq = runWithArgs(['--path=package-lock.json']);
  assert.equal(blockedEq.status, 2);

  const allowed = runWithArgs(['--path', 'Cargo.toml']);
  assert.equal(allowed.status, 0);
});

test('edit-guard CLI blocks delayed async pipe stdin without EAGAIN fail-open', async () => {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));

    setTimeout(() => {
      child.stdin.end(
        JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'docs/openapi.json' } }),
      );
    }, 50);
  });

  assert.equal(result.code, 2);
  assert.match(result.stderr, /make openapi/);
});
