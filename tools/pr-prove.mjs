#!/usr/bin/env node
/**
 * Reverse-falsification gate for `fix:` commits & PRs ("go red without the fix, green with it").
 *
 * For any commit/PR whose title starts with `fix:` (or `fix(scope):`):
 *   1. Runs `--test-cmd` on HEAD -> must PASS (green).
 *   2. Checks out an isolated temporary git worktree at HEAD, reverts non-test code
 *      files back to `--base` while keeping test files from HEAD, and runs `--test-cmd`
 *      -> must FAIL (red).
 *   3. If the reverted run still passes, reports `Not proven` and exits non-zero.
 *
 * Usage:
 *   node tools/pr-prove.mjs --base <git-ref> --test-cmd "<cmd>" [--head <git-ref>] [--title "<subject>"] [--force]
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIX_TITLE_RE = /^fix(?:\([^)]+\))?!?:/i;

export function isFixCommitTitle(title) {
  return FIX_TITLE_RE.test(String(title || '').trim());
}

export function isTestFilePath(relPath) {
  const p = relPath.split(path.sep).join('/');
  return (
    p.includes('/tests/') ||
    p.startsWith('tests/') ||
    /_test\.rs$/.test(p) ||
    /\.test\.[cm]?[jt]sx?$/.test(p) ||
    /-test\.(?:[cm]?[jt]sx?|py)$/.test(p) ||
    /\.spec\.[cm]?[jt]sx?$/.test(p)
  );
}

function runShell(cmd, cwd) {
  const res = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

/**
 * Executes reverse-falsification verification in an isolated temporary git worktree.
 */
export function runPrProve({
  rootDir = process.cwd(),
  baseRef = 'HEAD~1',
  headRef = 'HEAD',
  testCmd,
  title = null,
  force = false,
} = {}) {
  if (!testCmd) {
    throw new Error('runPrProve requires a non-empty testCmd');
  }

  const commitTitle =
    title ??
    execFileSync('git', ['log', '-1', '--format=%s', headRef], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();

  if (!force && !isFixCommitTitle(commitTitle)) {
    return {
      status: 'skipped',
      proven: true,
      title: commitTitle,
      reason: 'Commit subject does not start with fix:',
    };
  }

  const changedRaw = execFileSync('git', ['diff', '--name-status', baseRef, headRef], {
    cwd: rootDir,
    encoding: 'utf8',
  });

  const testFiles = [];
  const codeChanges = [];
  for (const line of changedRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [statusCode, ...rest] = line.split('\t');
    const filePath = rest[rest.length - 1];
    if (!filePath) continue;
    if (isTestFilePath(filePath)) {
      testFiles.push(filePath);
    } else {
      codeChanges.push({ status: statusCode[0], path: filePath });
    }
  }

  if (testFiles.length === 0) {
    return {
      status: 'not-proven',
      proven: false,
      title: commitTitle,
      reason: 'Not proven: fix: commit includes no test file changes.',
    };
  }

  if (codeChanges.length === 0) {
    return {
      status: 'not-proven',
      proven: false,
      title: commitTitle,
      reason: 'Not proven: fix: commit includes no non-test code changes to revert.',
    };
  }

  const tmpWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-pr-prove-'));
  try {
    execFileSync('git', ['worktree', 'add', '--detach', tmpWorktree, headRef], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Step 1: With fix (HEAD), tests MUST pass.
    const headRun = runShell(testCmd, tmpWorktree);
    if (!headRun.ok) {
      return {
        status: 'head-failed',
        proven: false,
        title: commitTitle,
        reason: `Not proven: test command failed on ${headRef} (exit ${headRun.status}).`,
        headOutput: `${headRun.stdout}\n${headRun.stderr}`.trim(),
      };
    }

    // Step 2: Revert only non-test code files to baseRef while preserving HEAD test files.
    for (const change of codeChanges) {
      if (change.status === 'A') {
        fs.rmSync(path.join(tmpWorktree, change.path), { force: true });
      } else {
        execFileSync('git', ['checkout', baseRef, '--', change.path], {
          cwd: tmpWorktree,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
    }

    const revertedRun = runShell(testCmd, tmpWorktree);
    if (revertedRun.ok) {
      return {
        status: 'not-proven',
        proven: false,
        title: commitTitle,
        testFiles,
        codeFiles: codeChanges.map((c) => c.path),
        reason:
          'Not proven: tests still passed after reverting production code changes back to base.',
      };
    }

    return {
      status: 'proven',
      proven: true,
      title: commitTitle,
      testFiles,
      codeFiles: codeChanges.map((c) => c.path),
      reason: 'Proven: tests pass on HEAD and fail when production fix is reverted.',
    };
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', tmpWorktree], {
        cwd: rootDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      fs.rmSync(tmpWorktree, { recursive: true, force: true });
    }
  }
}

function main() {
  const argv = process.argv.slice(2);
  let baseRef = 'HEAD~1';
  let headRef = 'HEAD';
  let testCmd = null;
  let title = null;
  let force = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base') baseRef = argv[++i];
    else if (argv[i] === '--head') headRef = argv[++i];
    else if (argv[i] === '--test-cmd') testCmd = argv[++i];
    else if (argv[i] === '--title') title = argv[++i];
    else if (argv[i] === '--force') force = true;
  }

  if (!testCmd) {
    console.error(
      'Usage: node tools/pr-prove.mjs --base <ref> --test-cmd "<cmd>" [--head <ref>] [--title "<subject>"] [--force]',
    );
    process.exit(2);
  }

  const res = runPrProve({ rootDir: process.cwd(), baseRef, headRef, testCmd, title, force });
  console.log(`[pr-prove] ${res.status}: ${res.reason}`);
  if (!res.proven) process.exit(1);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;
if (isMain) main();
