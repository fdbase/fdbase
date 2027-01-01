import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkBashCommand } from './bash-guard.mjs';

const HOOK_PATH = fileURLToPath(new URL('./bash-guard.mjs', import.meta.url));

function runWithHookStdin(command) {
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { id: 'tc_1', name: 'run_command', args: { CommandLine: command } },
    }),
    encoding: 'utf8',
  });
}

function runWithArgs(args) {
  return spawnSync(process.execPath, [HOOK_PATH, ...args], {
    encoding: 'utf8',
  });
}

test('blocks git commit/push with --no-verify or -n', () => {
  for (const cmd of [
    'git commit --no-verify -m "wip"',
    'git commit -n -m "wip"',
    'git commit -an -m "wip"',
    'git -C /tmp/repo commit --no-verify -m "wip"',
    'git push --no-verify origin feat/x',
    'git push -n origin feat/x',
    'bash -c "cd repo && git commit --no-verify -m x"',
  ]) {
    const res = checkBashCommand(cmd);
    assert.equal(res.blocked, true, `expected blocked: ${cmd}`);
    assert.equal(res.rule, 'no-verify');
    assert.match(res.message, /--no-verify/);
  }
});

test('blocks force-push to main or master, allows feature branch pushes', () => {
  for (const cmd of [
    'git push --force origin main',
    'git push -f origin master',
    'git push --force-with-lease origin main',
    'git push -f main',
    'git push origin +HEAD:main',
    'git push origin +HEAD:refs/heads/master',
  ]) {
    const res = checkBashCommand(cmd);
    assert.equal(res.blocked, true, `expected blocked: ${cmd}`);
    assert.equal(res.rule, 'force-push-protected');
    assert.match(res.message, /main|master/);
  }

  for (const ok of [
    'git push origin feat/guards',
    'git push --force-with-lease origin feat/guards',
    'git push origin main',
  ]) {
    assert.equal(checkBashCommand(ok).blocked, false, `expected allowed: ${ok}`);
  }
});

test('blocks bare pkill -f and killall with stop-port.mjs fix', () => {
  for (const cmd of [
    'pkill -f "fdbased --port 8080"',
    'pkill -9f vite',
    'sudo pkill -f node',
    'killall fdbased',
    'killall -9 node',
  ]) {
    const res = checkBashCommand(cmd);
    assert.equal(res.blocked, true, `expected blocked: ${cmd}`);
    assert.equal(res.rule, 'bare-process-kill');
    assert.match(res.message, /node tools\/stop-port\.mjs <port>/);
  }

  for (const ok of [
    'node tools/stop-port.mjs 8080',
    'kill 12345',
    'pkill -x fdbased',
    'pkill -f "[f]dbased --port 8080"',
  ]) {
    assert.equal(checkBashCommand(ok).blocked, false, `expected allowed: ${ok}`);
  }
});

test('blocks destructive rm -rf root/home and unconfirmed git reset --hard', () => {
  for (const cmd of [
    'rm -rf /',
    'rm -rf /*',
    'rm -fr ~',
    'rm -rf $HOME',
    'rm -r -f .',
    'sudo rm -rf /',
  ]) {
    const res = checkBashCommand(cmd);
    assert.equal(res.blocked, true, `expected blocked: ${cmd}`);
    assert.equal(res.rule, 'destructive-rm');
  }

  const resetBlocked = checkBashCommand('git reset --hard HEAD~1');
  assert.equal(resetBlocked.blocked, true);
  assert.equal(resetBlocked.rule, 'destructive-git-reset');
  assert.match(resetBlocked.message, /git stash|git restore/);

  // Explicit confirmation allows git reset --hard
  assert.equal(checkBashCommand('CONFIRM_DESTRUCTIVE=1 git reset --hard HEAD').blocked, false);
  // Targeted rm -rf on a normal subdir is allowed
  assert.equal(checkBashCommand('rm -rf ./tmp/test-output').blocked, false);
});

test('allows normal git commands and quoted mentions of blocked flags', () => {
  for (const ok of [
    "git commit -m 'fix: prevent --no-verify bypass'",
    'git commit -m "docs: never use pkill -f or rm -rf /"',
    'git commit -uno -m "feat: add guard"',
    'node tools/stop-port.mjs 8080',
    'cargo test --workspace',
    "cat <<'EOF'\ngit commit --no-verify\nrm -rf /\nEOF",
    '# git push --force origin main\nls -la',
  ]) {
    assert.equal(checkBashCommand(ok).blocked, false, `expected allowed: ${ok}`);
  }
});

test('bash-guard supports Agent PreToolUse stdin JSON and --cmd CLI flag', () => {
  const rDeny = runWithHookStdin('pkill -f "fdbased"');
  assert.equal(rDeny.status, 0);
  const denyJson = JSON.parse(rDeny.stdout);
  assert.equal(denyJson.decision, 'deny');
  assert.match(denyJson.reason, /stop-port\.mjs/);

  const rAllow = runWithHookStdin('node tools/stop-port.mjs 8080');
  assert.equal(rAllow.status, 0);
  assert.deepEqual(JSON.parse(rAllow.stdout), { decision: 'allow' });

  const rInvalid = spawnSync(process.execPath, [HOOK_PATH], {
    input: '{bad json',
    encoding: 'utf8',
  });
  assert.equal(rInvalid.status, 0);
  assert.equal(JSON.parse(rInvalid.stdout).decision, 'deny');

  const rCmd = runWithArgs(['--cmd', 'git commit --no-verify -m "x"']);
  assert.equal(rCmd.status, 2);
  assert.match(rCmd.stderr, /--no-verify/);

  const rOk = runWithArgs(['--cmd=node tools/stop-port.mjs 8080']);
  assert.equal(rOk.status, 0);
});

test('bash-guard blocks delayed async pipe stdin without EAGAIN fail-open', async () => {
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
          toolCall: { id: 'tc_2', name: 'run_command', args: { CommandLine: 'pkill -f fdbased' } },
        }),
      );
    }, 50);
  });

  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.decision, 'deny');
  assert.match(parsed.reason, /stop-port\.mjs/);
});

test('blocks long sleep and blocking gh CI watch polling, allows short sleep', () => {
  for (const cmd of ['sleep 30', 'sleep 120', 'gh run watch 12345', 'gh pr checks 42 --watch']) {
    const res = checkBashCommand(cmd);
    assert.equal(res.blocked, true, `expected blocked: ${cmd}`);
    assert.equal(res.rule, 'ci-polling');
  }
  for (const okCmd of ['sleep 2', 'gh run list --limit 5', 'gh pr checks 42']) {
    const res = checkBashCommand(okCmd);
    assert.equal(res.blocked, false, `expected allowed: ${okCmd}`);
  }
});
