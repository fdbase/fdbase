import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkEditPath } from './edit-guard.mjs';

const HOOK_PATH = fileURLToPath(new URL('./edit-guard.mjs', import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(HOOK_PATH), '../..');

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

test('edit-guard supports Agent PreToolUse stdin JSON (Path and TargetFile)', () => {
  const r1 = runWithStdin({
    hookEventName: 'PreToolUse',
    toolCall: { id: 'tc_1', name: 'edit_file', args: { Path: '/repo/docs/openapi.json' } },
  });
  assert.equal(r1.status, 0);
  const p1 = JSON.parse(r1.stdout);
  assert.equal(p1.decision, 'deny');
  assert.match(p1.reason, /make openapi/);

  const r2 = runWithStdin({
    hookEventName: 'PreToolUse',
    toolCall: { id: 'tc_2', name: 'write_to_file', args: { TargetFile: 'apps/web/pnpm-lock.yaml' } },
  });
  assert.equal(r2.status, 0);
  const p2 = JSON.parse(r2.stdout);
  assert.equal(p2.decision, 'deny');
  assert.match(p2.reason, /pnpm --dir apps\/web install/);

  const ok = runWithStdin({
    hookEventName: 'PreToolUse',
    toolCall: { id: 'tc_3', name: 'edit_file', args: { Path: 'crates/fdbase-core/src/lib.rs' } },
  });
  assert.equal(ok.status, 0);
  assert.deepEqual(JSON.parse(ok.stdout), { decision: 'allow' });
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

test('edit-guard blocks delayed async pipe stdin without EAGAIN fail-open', async () => {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));

    setTimeout(() => {
      child.stdin.end(
        JSON.stringify({
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc_4', name: 'edit_file', args: { Path: 'docs/openapi.json' } },
        }),
      );
    }, 50);
  });

  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.decision, 'deny');
  assert.match(parsed.reason, /make openapi/);
});

test('.agents/hooks.json configures valid PreToolUse hooks and .claude/settings.json is absent', () => {
  const hooksJsonPath = path.join(REPO_ROOT, '.agents', 'hooks.json');
  assert.equal(fs.existsSync(hooksJsonPath), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, '.claude', 'settings.json')), false);

  const cfg = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  assert.equal(Array.isArray(cfg['bash-guard']?.PreToolUse), true);
  assert.equal(Array.isArray(cfg['edit-guard']?.PreToolUse), true);
  assert.equal(cfg['bash-guard'].PreToolUse[0].matcher, 'run_command');
  assert.match(cfg['edit-guard'].PreToolUse[0].matcher, /edit_file/);
});
