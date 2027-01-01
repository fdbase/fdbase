import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { addWorktree, landWorktree, listWorktrees, removeWorktree, slugifyTask } from './wt.mjs';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeTempRepoWithOrigin() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-wt-test-'));
  const bare = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  git(['init', '--bare', '-b', 'main'], bare);
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'Test'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['add', 'README.md'], repo);
  git(['commit', '-m', 'chore: initial commit'], repo);
  git(['remote', 'add', 'origin', bare], repo);
  git(['push', '-u', 'origin', 'main'], repo);

  return { root, bare, repo, home };
}

test('slugifyTask normalizes names and rejects invalid slugs', () => {
  assert.equal(slugifyTask('Fix Auth / Flow!'), 'fix-auth-flow');
  assert.throws(() => slugifyTask('...'), /Invalid task slug/);
});

test('add, list, dirty guard, land with rebase/verify/push, and conflict abort work end-to-end', () => {
  const { root, repo, home } = makeTempRepoWithOrigin();
  try {
    // 1. Add worktree & initialize sandbox metadata
    const added = addWorktree('Feat One', { cwd: repo, skipDb: true, homeDir: home });
    assert.equal(added.status, 'created');
    assert.equal(added.branch, 'wt/feat-one');
    assert.equal(added.sandbox.mode, 'worktree');
    assert.ok(fs.existsSync(added.path));

    // Idempotent second call
    const added2 = addWorktree('feat-one', { cwd: repo, skipDb: true, homeDir: home });
    assert.equal(added2.status, 'exists');

    // Dirty guard prevents landing and non-forced removal
    fs.writeFileSync(path.join(added.path, 'feat.txt'), 'hello\n');
    const listed = listWorktrees({ cwd: repo });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].dirty, true);
    assert.throws(
      () => removeWorktree('feat-one', { cwd: repo, skipDb: true, skipPorts: true, homeDir: home }),
      /uncommitted change/,
    );
    assert.throws(
      () => landWorktree('feat-one', { cwd: repo, noVerify: true, skipDb: true, skipPorts: true, homeDir: home }),
      /uncommitted change/,
    );

    // Commit in worktree and advance main concurrently (non-conflicting)
    git(['add', 'feat.txt'], added.path);
    git(['commit', '-m', 'feat: add feat file'], added.path);
    fs.writeFileSync(path.join(repo, 'main.txt'), 'from main\n');
    git(['add', 'main.txt'], repo);
    git(['commit', '-m', 'docs: add main file'], repo);

    // Failing verify blocks land without mutating main
    assert.throws(
      () =>
        landWorktree('feat-one', {
          cwd: repo,
          verifyCmd: 'false',
          skipDb: true,
          skipPorts: true,
          homeDir: home,
        }),
      /verify command failed/,
    );
    assert.equal(fs.existsSync(path.join(repo, 'feat.txt')), false);

    // Passing verify lands, pushes to origin, removes worktree & branch, and cleans sandbox
    const landed = landWorktree('feat-one', {
      cwd: repo,
      verifyCmd: 'test -f feat.txt && test -f main.txt',
      skipDb: true,
      skipPorts: true,
      homeDir: home,
    });
    assert.equal(landed.status, 'landed');
    assert.equal(landed.commits_landed, 1);
    assert.equal(landed.pushed, true);
    assert.equal(landed.removed, true);
    assert.equal(landed.branch_deleted, true);
    assert.equal(fs.existsSync(path.join(repo, 'feat.txt')), true);
    assert.equal(fs.existsSync(added.path), false);
    assert.equal(fs.existsSync(added.sandbox.data_dir), false);

    // Rebase conflict aborts safely without leaving worktree mid-rebase
    const wtConflict = addWorktree('conflict-case', { cwd: repo, skipDb: true, homeDir: home });
    fs.writeFileSync(path.join(wtConflict.path, 'feat.txt'), 'branch side\n');
    git(['add', 'feat.txt'], wtConflict.path);
    git(['commit', '-m', 'feat: edit feat on branch'], wtConflict.path);

    fs.writeFileSync(path.join(repo, 'feat.txt'), 'main side\n');
    git(['add', 'feat.txt'], repo);
    git(['commit', '-m', 'feat: edit feat on main'], repo);

    assert.throws(
      () =>
        landWorktree('conflict-case', {
          cwd: repo,
          noVerify: true,
          skipDb: true,
          skipPorts: true,
          homeDir: home,
        }),
      /aborted safely/,
    );

    const removed = removeWorktree('conflict-case', {
      cwd: repo,
      force: true,
      deleteBranch: true,
      skipDb: true,
      skipPorts: true,
      homeDir: home,
    });
    assert.equal(removed.status, 'removed');
    assert.equal(removed.branch_deleted, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
