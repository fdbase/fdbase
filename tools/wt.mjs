#!/usr/bin/env node
/**
 * Self-contained git worktree orchestrator for fdbase (zero external dependencies).
 *
 * Keeps the main checkout permanently clean while enabling parallel multi-agent
 * development in isolated worktrees under `<repo>/.worktrees/<slug>`, with
 * automatic sandbox port/DB isolation (`tools/sandbox-env.mjs`) and a serialized
 * trunk landing lock (`land`).
 *
 * Usage:
 *   node tools/wt.mjs add    <task> [--base <ref>] [--branch <name>] [--skip-db] [--json]
 *   node tools/wt.mjs list   [--json]
 *   node tools/wt.mjs land   <task|branch|path> [--target <branch>] [--strategy ff|squash]
 *                            [--verify <cmd>] [--no-verify] [--push|--no-push] [--no-fetch]
 *                            [--keep] [-m <msg>] [--skip-db] [--json]
 *   node tools/wt.mjs remove <task|branch|path> [--force] [--delete-branch] [--skip-db] [--json]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanSandbox, initSandbox } from './sandbox-env.mjs';

const LOCK_POLL_MS = 100;
const LOCK_STALE_MS = 60_000;
const LOCK_TIMEOUT_MS = 120_000;

export function slugifyTask(raw) {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug || slug === '.' || slug === '..') {
    throw new Error(`Invalid task slug "${raw}". Use letters, digits, or hyphens.`);
  }
  return slug.slice(0, 64);
}

function runGit(args, cwd, { timeout = 60_000 } = {}) {
  const proc = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
  });
  if (proc.error) {
    return { status: 1, stdout: '', stderr: proc.error.message };
  }
  return {
    status: proc.status ?? 1,
    stdout: (proc.stdout || '').trim(),
    stderr: (proc.stderr || '').trim(),
  };
}

export function resolveMainCheckout(cwd = process.cwd()) {
  const common = runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (common.status !== 0 || !common.stdout) {
    throw new Error(`Not inside a git repository: ${cwd}`);
  }
  const gitCommonDir = path.resolve(common.stdout);
  const mainRoot = path.dirname(gitCommonDir);
  return { mainRoot, gitCommonDir };
}

export function parseWorktreeList(repoRoot) {
  const res = runGit(['worktree', 'list', '--porcelain'], repoRoot);
  if (res.status !== 0 || !res.stdout) return [];

  const entries = [];
  let cur = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur) {
        entries.push(cur);
        cur = null;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = {
        path: path.resolve(line.slice('worktree '.length).trim()),
        head: '',
        branch: '',
        bare: false,
        detached: false,
        prunable: false,
      };
    } else if (cur) {
      if (line.startsWith('HEAD ')) {
        cur.head = line.slice('HEAD '.length).trim().slice(0, 12);
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        cur.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'bare') {
        cur.bare = true;
      } else if (line === 'detached') {
        cur.detached = true;
      } else if (line.startsWith('prunable')) {
        cur.prunable = true;
      }
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function getDirtyLines(dir) {
  if (!fs.existsSync(dir)) return [];
  const res = runGit(['status', '--porcelain'], dir);
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

function withLandLock(gitCommonDir, fn) {
  const lockDir = path.join(gitCommonDir, 'wt-land.lock');
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(
        ownerFile,
        JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
        'utf8',
      );
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const raw = fs.readFileSync(ownerFile, 'utf8');
        const info = JSON.parse(raw);
        const dead = info?.pid && !isPidAlive(Number(info.pid));
        const stale = info?.startedAt && Date.now() - Number(info.startedAt) > LOCK_STALE_MS;
        if (dead || stale) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        const stat = fs.existsSync(lockDir) ? fs.statSync(lockDir) : null;
        if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for trunk land lock: ${lockDir}`);
      }
      sleepSync(LOCK_POLL_MS);
    }
  }

  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function resolveSecondaryWorktree(mainRoot, target) {
  const entries = parseWorktreeList(mainRoot);
  const raw = String(target || '').trim();
  let slugPath = null;
  try {
    slugPath = path.resolve(mainRoot, '.worktrees', slugifyTask(raw));
  } catch {
    slugPath = null;
  }
  const absPath = path.resolve(raw);

  for (const wt of entries) {
    if (wt.path === mainRoot) continue;
    if (
      wt.path === absPath ||
      (slugPath && wt.path === slugPath) ||
      wt.branch === raw ||
      wt.branch === `wt/${raw}`
    ) {
      return wt;
    }
  }

  throw new Error(`No secondary worktree matching "${target}" found in ${mainRoot}.`);
}

export function listWorktrees({ cwd = process.cwd() } = {}) {
  const { mainRoot } = resolveMainCheckout(cwd);
  const entries = parseWorktreeList(mainRoot);
  return entries
    .filter((wt) => wt.path !== mainRoot)
    .map((wt) => {
      const exists = fs.existsSync(wt.path);
      const dirtyLines = exists ? getDirtyLines(wt.path) : [];
      return {
        path: wt.path,
        branch: wt.branch || (wt.detached ? '(detached)' : ''),
        head: wt.head,
        exists,
        dirty: dirtyLines.length > 0,
        dirty_count: dirtyLines.length,
        prunable: wt.prunable,
      };
    });
}

function ensureWorktreesExcluded(gitCommonDir) {
  const excludeFile = path.join(gitCommonDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  const hasEntry = current.split(/\r?\n/).some((line) => line.trim() === '.worktrees/' || line.trim() === '/.worktrees/');
  if (!hasEntry) {
    const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(excludeFile, `${current}${prefix}/.worktrees/\n`, 'utf8');
  }
}

export function addWorktree(
  task,
  { cwd = process.cwd(), base = null, branch = null, skipDb = false, homeDir } = {},
) {
  const { mainRoot, gitCommonDir } = resolveMainCheckout(cwd);
  ensureWorktreesExcluded(gitCommonDir);
  const slug = slugifyTask(task);
  const branchName = String(branch || `wt/${slug}`).trim();
  const dst = path.resolve(mainRoot, '.worktrees', slug);

  const existing = parseWorktreeList(mainRoot);
  for (const wt of existing) {
    if (wt.path === dst && fs.existsSync(dst)) {
      const sandbox = initSandbox(dst, { skipDb, ...(homeDir ? { homeDir } : {}) });
      return { task: slug, branch: wt.branch || branchName, path: dst, status: 'exists', sandbox };
    }
    if (wt.branch === branchName) {
      throw new Error(`Branch "${branchName}" is already checked out in worktree: ${wt.path}`);
    }
  }

  if (fs.existsSync(dst)) {
    throw new Error(`Destination path already exists and is not a registered worktree: ${dst}`);
  }

  const headCheck = runGit(['rev-parse', '--verify', 'HEAD'], mainRoot);
  if (headCheck.status !== 0) {
    throw new Error(`Repository has no commits yet: ${mainRoot}`);
  }

  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const brExists = runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], mainRoot);
  const cmd =
    brExists.status === 0
      ? ['worktree', 'add', dst, branchName]
      : ['worktree', 'add', '-b', branchName, dst, ...(base ? [base] : [])];

  const added = runGit(cmd, mainRoot, { timeout: 120_000 });
  if (added.status !== 0) {
    throw new Error(added.stderr || added.stdout || `git worktree add failed (exit ${added.status})`);
  }

  const sandbox = initSandbox(dst, { skipDb, ...(homeDir ? { homeDir } : {}) });
  return { task: slug, branch: branchName, path: dst, status: 'created', sandbox };
}

export function removeWorktree(
  target,
  { cwd = process.cwd(), force = false, deleteBranch = false, skipDb = false, skipPorts = false, homeDir } = {},
) {
  const { mainRoot } = resolveMainCheckout(cwd);
  const matched = resolveSecondaryWorktree(mainRoot, target);

  if (fs.existsSync(matched.path) && !force) {
    const dirty = getDirtyLines(matched.path);
    if (dirty.length > 0) {
      throw new Error(
        `Worktree "${matched.path}" has ${dirty.length} uncommitted change(s). Commit/stash first or pass --force.`,
      );
    }
  }

  const sandboxClean = cleanSandbox(matched.path, {
    skipDb,
    skipPorts,
    ...(homeDir ? { homeDir } : {}),
  });

  const rmCmd = ['worktree', 'remove', ...(force ? ['--force'] : []), matched.path];
  const rm = runGit(rmCmd, mainRoot);
  if (rm.status !== 0) {
    throw new Error(rm.stderr || rm.stdout || `git worktree remove failed (exit ${rm.status})`);
  }
  runGit(['worktree', 'prune'], mainRoot);

  let branchDeleted = false;
  if (deleteBranch && matched.branch) {
    const del = runGit(['branch', force ? '-D' : '-d', matched.branch], mainRoot);
    branchDeleted = del.status === 0;
  }

  return {
    path: matched.path,
    branch: matched.branch,
    status: 'removed',
    branch_deleted: branchDeleted,
    sandbox_clean: sandboxClean,
  };
}

export function landWorktree(
  target,
  {
    cwd = process.cwd(),
    targetBranch = null,
    strategy = 'ff',
    verifyCmd = null,
    noVerify = false,
    pushMode = 'auto',
    noFetch = false,
    keep = false,
    message = null,
    skipDb = false,
    skipPorts = false,
    homeDir,
  } = {},
) {
  if (!['ff', 'squash'].includes(strategy)) {
    throw new Error(`Invalid strategy "${strategy}". Expected "ff" or "squash".`);
  }
  if (!['auto', 'always', 'never'].includes(pushMode)) {
    throw new Error(`Invalid pushMode "${pushMode}".`);
  }

  const { mainRoot, gitCommonDir } = resolveMainCheckout(cwd);
  ensureWorktreesExcluded(gitCommonDir);
  const matched = resolveSecondaryWorktree(mainRoot, target);
  const wtPath = matched.path;
  const wtBranch = matched.branch;

  if (!fs.existsSync(wtPath)) {
    throw new Error(`Worktree directory does not exist: ${wtPath}`);
  }

  return withLandLock(gitCommonDir, () => {
    const wtDirty = getDirtyLines(wtPath);
    if (wtDirty.length > 0) {
      throw new Error(
        `Worktree "${wtPath}" has ${wtDirty.length} uncommitted change(s). Commit all work before landing.`,
      );
    }

    const curBranch = runGit(['symbolic-ref', '--short', 'HEAD'], mainRoot);
    if (curBranch.status !== 0 || !curBranch.stdout) {
      throw new Error(`Main checkout "${mainRoot}" is detached. Checkout main/target branch first.`);
    }
    const resolvedTarget = String(targetBranch || curBranch.stdout).trim();
    if (curBranch.stdout !== resolvedTarget) {
      throw new Error(
        `Main checkout is on "${curBranch.stdout}", expected "${resolvedTarget}". Switch main checkout or pass --target.`,
      );
    }

    const mainDirty = getDirtyLines(mainRoot);
    if (mainDirty.length > 0) {
      throw new Error(
        `Main checkout "${mainRoot}" has ${mainDirty.length} uncommitted change(s). Keep trunk clean before landing.`,
      );
    }

    const hasOrigin = runGit(['remote', 'get-url', 'origin'], mainRoot).status === 0;
    if (hasOrigin && !noFetch) {
      const fetched = runGit(['fetch', 'origin', resolvedTarget], mainRoot, { timeout: 60_000 });
      if (fetched.status === 0) {
        const hasRemoteRef =
          runGit(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${resolvedTarget}`], mainRoot).status === 0;
        if (hasRemoteRef) {
          const behind =
            runGit(['merge-base', '--is-ancestor', 'HEAD', `origin/${resolvedTarget}`], mainRoot).status === 0;
          if (behind) {
            const ff = runGit(['merge', '--ff-only', `origin/${resolvedTarget}`], mainRoot);
            if (ff.status !== 0) {
              throw new Error(`Failed to fast-forward "${resolvedTarget}" to origin/${resolvedTarget}: ${ff.stderr}`);
            }
          }
        }
      }
    }

    const rb = runGit(['rebase', resolvedTarget], wtPath, { timeout: 60_000 });
    if (rb.status !== 0) {
      runGit(['rebase', '--abort'], wtPath);
      throw new Error(
        `Rebase onto "${resolvedTarget}" conflicted and was aborted safely: ${rb.stderr || rb.stdout}`,
      );
    }

    const rebasedHead = runGit(['rev-parse', 'HEAD'], wtPath).stdout;
    const aheadRes = runGit(['rev-list', '--count', `${resolvedTarget}..${rebasedHead}`], mainRoot);
    const aheadCount = Number.parseInt(aheadRes.stdout, 10) || 0;

    let ranVerify = null;
    if (!noVerify) {
      const effectiveCmd =
        verifyCmd ||
        (fs.existsSync(path.join(wtPath, 'tools', 'smart-test.mjs')) ? 'node tools/smart-test.mjs' : null);
      if (effectiveCmd) {
        ranVerify = effectiveCmd;
        const vProc = spawnSync('bash', ['-lc', effectiveCmd], {
          cwd: wtPath,
          encoding: 'utf8',
          timeout: 900_000,
        });
        if (vProc.status !== 0) {
          const tail = `${vProc.stdout || ''}\n${vProc.stderr || ''}`
            .trim()
            .split(/\r?\n/)
            .slice(-15)
            .join('\n');
          throw new Error(
            `Post-rebase verify command failed (exit ${vProc.status}): ${effectiveCmd}\n${tail}`,
          );
        }
      }
    }

    if (aheadCount > 0) {
      if (strategy === 'ff') {
        const merged = runGit(['merge', '--ff-only', rebasedHead], mainRoot);
        if (merged.status !== 0) {
          throw new Error(`Fast-forward merge into "${resolvedTarget}" failed: ${merged.stderr || merged.stdout}`);
        }
      } else {
        const sq = runGit(['merge', '--squash', rebasedHead], mainRoot);
        if (sq.status !== 0) {
          runGit(['reset', '--merge'], mainRoot);
          throw new Error(`Squash merge into "${resolvedTarget}" failed: ${sq.stderr || sq.stdout}`);
        }
        let commitMsg = String(message || '').trim();
        if (!commitMsg) {
          const lastSubj = runGit(['log', '-1', '--pretty=%s', rebasedHead], mainRoot).stdout;
          commitMsg = lastSubj || `feat: land ${wtBranch || path.basename(wtPath)}`;
        }
        const committed = runGit(['commit', '-m', commitMsg], mainRoot);
        if (committed.status !== 0) {
          throw new Error(`Squash commit failed: ${committed.stderr || committed.stdout}`);
        }
      }
    }

    const landedHead = runGit(['rev-parse', 'HEAD'], mainRoot).stdout;

    let pushed = false;
    let pushReason = 'skipped';
    if (pushMode === 'never') {
      pushReason = 'disabled';
    } else if (!hasOrigin) {
      if (pushMode === 'always') {
        throw new Error('--push requested but repository has no "origin" remote.');
      }
      pushReason = 'no_origin';
    } else {
      const p = runGit(['push', 'origin', resolvedTarget], mainRoot, { timeout: 120_000 });
      if (p.status !== 0) {
        throw new Error(
          `Landed "${resolvedTarget}" (${landedHead.slice(0, 12)}), but push failed: ${p.stderr || p.stdout}`,
        );
      }
      pushed = true;
      pushReason = 'pushed';
    }

    let removed = false;
    let branchDeleted = false;
    let sandboxClean = null;
    if (!keep) {
      if (strategy === 'ff') {
        const anc = runGit(['merge-base', '--is-ancestor', rebasedHead, resolvedTarget], mainRoot);
        if (anc.status !== 0) {
          throw new Error(
            `Refusing to remove "${wtPath}": ${rebasedHead.slice(0, 12)} is not an ancestor of "${resolvedTarget}".`,
          );
        }
      }
      sandboxClean = cleanSandbox(wtPath, {
        skipDb,
        skipPorts,
        ...(homeDir ? { homeDir } : {}),
      });
      const rm = runGit(['worktree', 'remove', wtPath], mainRoot);
      if (rm.status !== 0) {
        throw new Error(
          `Landed "${resolvedTarget}" (${landedHead.slice(0, 12)}), but worktree removal failed: ${rm.stderr || rm.stdout}`,
        );
      }
      removed = true;
      runGit(['worktree', 'prune'], mainRoot);
      if (wtBranch && wtBranch !== resolvedTarget) {
        const del = runGit(['branch', strategy === 'ff' ? '-d' : '-D', wtBranch], mainRoot);
        branchDeleted = del.status === 0;
      }
    }

    return {
      target_branch: resolvedTarget,
      branch: wtBranch,
      path: wtPath,
      strategy,
      commits_landed: aheadCount,
      rebased_head: rebasedHead.slice(0, 12),
      landed_head: landedHead.slice(0, 12),
      verified: ranVerify,
      pushed,
      push_reason: pushReason,
      removed,
      branch_deleted: branchDeleted,
      sandbox_clean: sandboxClean,
      status: 'landed',
    };
  });
}

function parseCli(argv) {
  const action = argv[0];
  const positionals = [];
  const opts = {
    base: null,
    branch: null,
    target: null,
    strategy: 'ff',
    verify: null,
    noVerify: false,
    push: false,
    noPush: false,
    noFetch: false,
    keep: false,
    force: false,
    deleteBranch: false,
    message: null,
    skipDb: false,
    json: false,
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (a === '--branch' && argv[i + 1]) opts.branch = argv[++i];
    else if (a === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (a === '--strategy' && argv[i + 1]) opts.strategy = argv[++i];
    else if (a === '--verify' && argv[i + 1]) opts.verify = argv[++i];
    else if ((a === '-m' || a === '--message') && argv[i + 1]) opts.message = argv[++i];
    else if (a === '--no-verify') opts.noVerify = true;
    else if (a === '--push') opts.push = true;
    else if (a === '--no-push') opts.noPush = true;
    else if (a === '--no-fetch') opts.noFetch = true;
    else if (a === '--keep') opts.keep = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--delete-branch') opts.deleteBranch = true;
    else if (a === '--skip-db') opts.skipDb = true;
    else if (a === '--json') opts.json = true;
    else if (!a.startsWith('-')) positionals.push(a);
  }

  return { action, target: positionals[0] || null, opts };
}

function main() {
  const { action, target, opts } = parseCli(process.argv.slice(2));
  try {
    if (action === 'list') {
      const items = listWorktrees();
      if (opts.json) {
        console.log(JSON.stringify({ total: items.length, worktrees: items }, null, 2));
        return;
      }
      if (items.length === 0) {
        console.log('No secondary git worktrees found.');
        return;
      }
      console.log(`Active Secondary Worktrees (${items.length}):`);
      for (const it of items) {
        const flags = [];
        if (it.dirty) flags.push(`dirty:${it.dirty_count}`);
        if (!it.exists) flags.push('missing');
        if (it.prunable) flags.push('prunable');
        const sfx = flags.length ? ` [${flags.join(', ')}]` : '';
        console.log(`  - ${it.branch} @ ${it.head}${sfx} -> ${it.path}`);
      }
      return;
    }

    if (action === 'add') {
      if (!target) throw new Error('Usage: node tools/wt.mjs add <task> [--base <ref>] [--branch <name>]');
      const res = addWorktree(target, {
        base: opts.base,
        branch: opts.branch,
        skipDb: opts.skipDb,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`[${res.status.toUpperCase()}] (${res.branch}) -> ${res.path}`);
      if (res.sandbox?.server_port) {
        console.log(
          `  sandbox: server=:${res.sandbox.server_port} web=:${res.sandbox.web_port} db=${res.sandbox.db_name}`,
        );
      }
      console.log(`  land:    make wt-land TASK=${res.task}`);
      console.log(`  remove:  make wt-remove TASK=${res.task}`);
      return;
    }

    if (action === 'land') {
      if (!target) throw new Error('Usage: node tools/wt.mjs land <task|branch|path> [options]');
      const pushMode = opts.noPush ? 'never' : opts.push ? 'always' : 'auto';
      const res = landWorktree(target, {
        targetBranch: opts.target,
        strategy: opts.strategy,
        verifyCmd: opts.verify,
        noVerify: opts.noVerify,
        pushMode,
        noFetch: opts.noFetch,
        keep: opts.keep,
        message: opts.message,
        skipDb: opts.skipDb,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const pushed = res.pushed ? ' + pushed' : ` (${res.push_reason})`;
      const cleaned = res.removed ? ' + cleaned' : ' (kept)';
      console.log(
        `[LANDED] ${res.branch} -> ${res.target_branch} @ ${res.landed_head} (${res.commits_landed} commit(s))${pushed}${cleaned}`,
      );
      return;
    }

    if (action === 'remove') {
      if (!target) throw new Error('Usage: node tools/wt.mjs remove <task|branch|path> [--force] [--delete-branch]');
      const res = removeWorktree(target, {
        force: opts.force,
        deleteBranch: opts.deleteBranch,
        skipDb: opts.skipDb,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`[REMOVED] ${res.branch}${res.branch_deleted ? ' (branch deleted)' : ''} <- ${res.path}`);
      return;
    }

    console.error('Usage: node tools/wt.mjs <add|list|land|remove> ...');
    process.exit(1);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
