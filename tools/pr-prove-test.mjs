import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isFixCommitTitle, runPrProve } from './pr-prove.mjs';

function initGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-pr-prove-test-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  return dir;
}

test('pr-prove proves genuine fix: commits and rejects fake fix: commits as Not proven', () => {
  assert.equal(isFixCommitTitle('fix(sse): reset cursor on resync'), true);
  assert.equal(isFixCommitTitle('feat(qa): add lints'), false);

  const dir = initGitRepo();
  try {
    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export function add(a, b) { return a - b; }\n');
    fs.writeFileSync(
      path.join(dir, 'calc-test.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\nassert.equal(typeof add, 'function');\n",
    );
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'chore: initial buggy baseline'], { cwd: dir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    // 1. Fake fix: test passes even when bug is still present -> Not proven
    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export function add(a, b) { return a + b; }\n');
    fs.writeFileSync(
      path.join(dir, 'calc-test.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\nassert.equal(add(2, 0), 2);\n",
    );
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'fix(calc): pretend regression test'], { cwd: dir });

    const fakeResult = runPrProve({
      rootDir: dir,
      baseRef: baseSha,
      headRef: 'HEAD',
      testCmd: 'node calc-test.mjs',
    });
    assert.equal(fakeResult.proven, false);
    assert.equal(fakeResult.status, 'not-proven');
    assert.match(fakeResult.reason, /Not proven/);

    // 2. Real fix: test fails when calc.mjs is reverted to baseSha and passes on HEAD -> Proven
    fs.writeFileSync(
      path.join(dir, 'calc-test.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\nassert.equal(add(2, 3), 5);\n",
    );
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'fix(calc): genuinely verify addition'], { cwd: dir });

    const realResult = runPrProve({
      rootDir: dir,
      baseRef: baseSha,
      headRef: 'HEAD',
      testCmd: 'node calc-test.mjs',
    });
    assert.equal(realResult.proven, true);
    assert.equal(realResult.status, 'proven');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
