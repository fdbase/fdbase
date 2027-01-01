#!/usr/bin/env node
/**
 * PreToolUse bash guard for fdbase (`.agents/hooks.json` protocol + CLI mode).
 * Blocks high-risk or gate-bypassing shell commands and prints an exact safe alternative.
 *
 * Input modes:
 *   1. Agent PreToolUse stdin JSON:
 *      { "hookEventName": "PreToolUse", "toolCall": { "name": "run_command", "args": { "CommandLine": "..." } } }
 *      -> emits `{ "decision": "allow" }` or `{ "decision": "deny", "reason": "..." }` on stdout with exit 0.
 *   2. CLI flag: node tools/hooks/bash-guard.mjs --cmd <string>
 *      -> exits 0 when allowed, or exits 2 with reason on stderr when blocked.
 */

import fs from 'node:fs';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

const HEREDOC_RE = /^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const PROTECTED_BRANCHES = new Set(['main', 'master']);

const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const WRAPPER_SPECS = new Map([
  ['sudo', { flagsWithArg: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U']), allowEnv: true }],
  ['doas', { flagsWithArg: new Set(['-u']), allowEnv: false }],
  ['env', { flagsWithArg: new Set(['-u', '-C', '-S', '--unset', '--chdir']), allowEnv: true }],
  ['nice', { flagsWithArg: new Set(['-n', '--adjustment']), allowEnv: false }],
  ['timeout', { flagsWithArg: new Set(['-k', '-s', '--kill-after', '--signal']), positionalSkip: 1, allowEnv: false }],
  ['gtimeout', { flagsWithArg: new Set(['-k', '-s', '--kill-after', '--signal']), positionalSkip: 1, allowEnv: false }],
  ['nohup', { flagsWithArg: new Set(), allowEnv: false }],
  ['command', { flagsWithArg: new Set(), allowEnv: false }],
  ['time', { flagsWithArg: new Set(['-o', '-f']), allowEnv: false }],
  ['exec', { flagsWithArg: new Set(['-a']), allowEnv: false }],
]);

const GIT_GLOBAL_OPTS_WITH_ARG = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

/**
 * Splits a shell command string into simple command token lists while ignoring
 * comments, heredoc bodies, and separators inside quotes.
 * @param {string} input
 * @returns {string[][]}
 */
function parseSimpleCommands(input) {
  const commands = [];
  let current = [];
  let token = '';
  let inToken = false;
  let quote = null;
  const pendingHeredocs = [];

  const pushToken = () => {
    if (inToken) {
      current.push(token);
      token = '';
      inToken = false;
    }
  };

  const pushCommand = () => {
    pushToken();
    if (current.length > 0) {
      commands.push(current);
      current = [];
    }
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < input.length) {
        token += input[i + 1];
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    // Unquoted mode
    if (ch === '\\' && i + 1 < input.length) {
      if (input[i + 1] === '\n') {
        i += 1;
      } else {
        inToken = true;
        token += input[i + 1];
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }

    if (ch === '#' && !inToken) {
      while (i < input.length && input[i] !== '\n') i += 1;
      i -= 1;
      continue;
    }

    if (ch === '<' && input[i + 1] === '<' && input[i + 2] !== '<') {
      const m = HEREDOC_RE.exec(input.slice(i));
      if (m) {
        pushToken();
        pendingHeredocs.push(m[2]);
        i += m[0].length - 1;
        continue;
      }
    }

    if (ch === '\n') {
      pushCommand();
      if (pendingHeredocs.length > 0) {
        for (const delim of pendingHeredocs.splice(0)) {
          let cursor = i + 1;
          while (cursor < input.length) {
            const nl = input.indexOf('\n', cursor);
            const lineEnd = nl === -1 ? input.length : nl;
            const line = input.slice(cursor, lineEnd);
            cursor = nl === -1 ? input.length : nl + 1;
            if (line.trim() === delim) break;
          }
          i = cursor - 1;
        }
      }
      continue;
    }

    if (ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      pushCommand();
      continue;
    }

    if (ch === '&' || ch === '|') {
      pushCommand();
      if (input[i + 1] === ch) i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    inToken = true;
    token += ch;
  }

  pushCommand();
  return commands;
}

/**
 * Strips leading env assignments and wrapper commands (sudo, env, nice, timeout, etc.),
 * and records any env assignments seen on the command.
 */
function unwrapCommand(tokens) {
  const envVars = new Map();
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (ENV_ASSIGN_RE.test(tok)) {
      const eq = tok.indexOf('=');
      envVars.set(tok.slice(0, eq), tok.slice(eq + 1));
      idx += 1;
      continue;
    }

    const bin = path.posix.basename(tok);
    const spec = WRAPPER_SPECS.get(bin);
    if (!spec) break;

    idx += 1;
    let skippedPositional = 0;
    while (idx < tokens.length) {
      const arg = tokens[idx];
      if (arg === '--') {
        idx += 1;
        break;
      }
      if (spec.allowEnv && ENV_ASSIGN_RE.test(arg)) {
        const eq = arg.indexOf('=');
        envVars.set(arg.slice(0, eq), arg.slice(eq + 1));
        idx += 1;
        continue;
      }
      if (arg.startsWith('-')) {
        if (spec.flagsWithArg.has(arg)) {
          idx += 2;
        } else {
          idx += 1;
        }
        continue;
      }
      if (spec.positionalSkip && skippedPositional < spec.positionalSkip) {
        skippedPositional += 1;
        idx += 1;
        continue;
      }
      break;
    }
  }

  return { argv: tokens.slice(idx), envVars };
}

function checkGitCommand(argv, envVars) {
  let i = 1;
  while (i < argv.length) {
    const arg = argv[i];
    if (GIT_GLOBAL_OPTS_WITH_ARG.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      i += 1;
      continue;
    }
    break;
  }

  const subcmd = argv[i];
  const rest = argv.slice(i + 1);
  if (!subcmd) return null;

  // Rule (a): git commit / git push with --no-verify or -n
  if (subcmd === 'commit' || subcmd === 'push') {
    const takesValue =
      subcmd === 'commit'
        ? new Set(['-m', '-F', '-C', '-c', '-t', '--message', '--file', '--author', '--date', '--cleanup', '-u', '-S'])
        : new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

    for (let j = 0; j < rest.length; j++) {
      const arg = rest[j];
      if (arg === '--') break;
      if (takesValue.has(arg)) {
        j += 1;
        continue;
      }
      if (arg === '--no-verify' || arg === '-n') {
        return {
          blocked: true,
          rule: 'no-verify',
          message: `Bypassing git hooks with \`git ${subcmd} ${arg}\` is blocked. Fix: resolve the pre-commit/pre-push lint or test failure and re-run \`git ${subcmd}\` without --no-verify / -n.`,
        };
      }
      // Combined short flags like -an, -fn (avoid matching -uno or -m"foo")
      if (
        arg.startsWith('-') &&
        !arg.startsWith('--') &&
        arg.length > 2 &&
        !/^-[mFCctuSo]/.test(arg) &&
        arg.slice(1).includes('n')
      ) {
        return {
          blocked: true,
          rule: 'no-verify',
          message: `Bypassing git hooks with \`git ${subcmd} ${arg}\` is blocked. Fix: resolve the pre-commit/pre-push failure and re-run \`git ${subcmd}\` without -n / --no-verify.`,
        };
      }
    }
  }

  // Rule (b): git push --force / -f to main/master
  if (subcmd === 'push') {
    let isForce = false;
    const positionals = [];
    const pushOptsWithArg = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

    for (let j = 0; j < rest.length; j++) {
      const arg = rest[j];
      if (arg === '--') {
        positionals.push(...rest.slice(j + 1));
        break;
      }
      if (pushOptsWithArg.has(arg)) {
        j += 1;
        continue;
      }
      if (
        arg === '--force' ||
        arg === '-f' ||
        arg === '--force-with-lease' ||
        arg.startsWith('--force-with-lease=') ||
        (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('f'))
      ) {
        isForce = true;
        continue;
      }
      if (arg.startsWith('-')) continue;
      positionals.push(arg);
    }

    const targetsProtected = positionals.some((ref) => {
      const cleaned = ref.replace(/^\+/, '');
      const dest = cleaned.includes(':') ? cleaned.split(':').pop() : cleaned;
      const branch = dest.replace(/^refs\/heads\//, '').replace(/^origin\//, '');
      return PROTECTED_BRANCHES.has(branch);
    });
    const hasPlusRefToProtected = positionals.some((ref) => {
      if (!ref.startsWith('+')) return false;
      const cleaned = ref.slice(1);
      const dest = cleaned.includes(':') ? cleaned.split(':').pop() : cleaned;
      const branch = dest.replace(/^refs\/heads\//, '');
      return PROTECTED_BRANCHES.has(branch);
    });

    if ((isForce && targetsProtected) || hasPlusRefToProtected) {
      return {
        blocked: true,
        rule: 'force-push-protected',
        message:
          'Force-pushing to `main` or `master` is blocked. Fix: push to a feature/worktree branch and merge through a pull request or fast-forward without `--force` / `-f`.',
      };
    }
  }

  // Rule (d): git reset --hard without explicit confirmation
  if (subcmd === 'reset' && rest.includes('--hard') && envVars.get('CONFIRM_DESTRUCTIVE') !== '1') {
    return {
      blocked: true,
      rule: 'destructive-git-reset',
      message:
        '`git reset --hard` discards uncommitted work and is blocked without explicit confirmation. Fix: use `git stash` or `git restore <file>` to preserve changes, or ask the user to confirm before running with `CONFIRM_DESTRUCTIVE=1`.',
    };
  }

  return null;
}

function checkProcessKillCommand(bin, argv) {
  // Rule (c): bare `pkill -f` or `killall`
  if (bin === 'killall') {
    return {
      blocked: true,
      rule: 'bare-process-kill',
      message:
        '`killall` can terminate unrelated processes across worktrees. Fix: stop by port using `node tools/stop-port.mjs <port>` or terminate a specific PID with `kill <pid>`.',
    };
  }

  if (bin === 'pkill') {
    let hasFullMatch = false;
    const args = argv.slice(1);
    const positionals = [];
    const optsWithArg = new Set(['-u', '-U', '-g', '-G', '-P', '-s', '-t', '-F']);

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--') {
        positionals.push(...args.slice(i + 1));
        break;
      }
      if (optsWithArg.has(arg)) {
        i += 1;
        continue;
      }
      if (arg === '-f' || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('f'))) {
        hasFullMatch = true;
        continue;
      }
      if (arg.startsWith('-')) continue;
      positionals.push(arg);
    }

    if (hasFullMatch) {
      const pattern = positionals[0] ?? '';
      // Bracket trick `[x]pattern` prevents matching the shell itself, but bare `pkill -f` is blocked.
      const hasBracketGuard = /^\[[^\]]\]/.test(pattern);
      if (!hasBracketGuard) {
        return {
          blocked: true,
          rule: 'bare-process-kill',
          message:
            'Bare `pkill -f` can match its own shell or unrelated dev servers. Fix: use `node tools/stop-port.mjs <port>` (or `kill <pid>` / `pkill -x <exact-name>`).',
        };
      }
    }
  }

  return null;
}

function checkRmCommand(argv) {
  let recursive = false;
  let force = false;
  const targets = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      targets.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--recursive') {
      recursive = true;
      continue;
    }
    if (arg === '--force') {
      force = true;
      continue;
    }
    if (arg.startsWith('-') && !arg.startsWith('--')) {
      const flags = arg.slice(1);
      if (flags.includes('r') || flags.includes('R')) recursive = true;
      if (flags.includes('f')) force = true;
      continue;
    }
    targets.push(arg);
  }

  if (!recursive || !force) return null;

  for (const target of targets) {
    const normalized = target.replace(/\/+$/, '') || '/';
    const isRootOrHome =
      normalized === '/' ||
      normalized === '/*' ||
      normalized === '~' ||
      normalized === '~/*' ||
      normalized === '$HOME' ||
      normalized === '${HOME}' ||
      normalized === '.' ||
      normalized === '..' ||
      /^\/\*$/.test(target) ||
      /^~\/\*$/.test(target);

    if (isRootOrHome) {
      return {
        blocked: true,
        rule: 'destructive-rm',
        message: `Destructive recursive delete targeting "${target}" is blocked. Fix: target a specific project subdirectory or temporary directory (e.g., \`rm -rf ./tmp/cache\`).`,
      };
    }
  }

  return null;
}

function checkPollingCommand(bin, argv) {
  if (bin === 'sleep') {
    const raw = argv[1];
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 30) {
      return {
        blocked: true,
        rule: 'ci-polling',
        message:
          'Long foreground `sleep` (>= 30s) wastes turn budget and blocks agents. Fix: rely on async notifications or run fast local checks (`make smart-fast`) instead of polling with `sleep`.',
      };
    }
  }

  if (bin === 'gh') {
    const sub1 = argv[1];
    const sub2 = argv[2];
    if (sub1 === 'run' && sub2 === 'watch') {
      return {
        blocked: true,
        rule: 'ci-polling',
        message:
          '`gh run watch` blocks the agent waiting on remote CI. Fix: treat remote CI as an async safety net in fast-dev mode, or check status non-blockingly with `gh run list --limit 5`.',
      };
    }
    if (sub1 === 'pr' && sub2 === 'checks' && argv.includes('--watch')) {
      return {
        blocked: true,
        rule: 'ci-polling',
        message:
          '`gh pr checks --watch` blocks the agent waiting on remote CI. Fix: check status non-blockingly with `gh pr checks <n>` without `--watch`.',
      };
    }
  }

  return null;
}

function inspectTokens(tokens, depth = 0) {
  if (depth > 4 || tokens.length === 0) return null;
  const { argv, envVars } = unwrapCommand(tokens);
  if (argv.length === 0) return null;

  const bin = path.posix.basename(argv[0]);

  // Recursively inspect `sh -c "..."` / `bash -c "..."`
  if (SHELL_BINARIES.has(bin)) {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '-c' || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('c'))) {
        const innerCmd = argv[i + 1];
        if (innerCmd) {
          const innerResult = checkBashCommandInternal(innerCmd, depth + 1);
          if (innerResult.blocked) return innerResult;
        }
        break;
      }
    }
  }

  if (bin === 'git') {
    const hit = checkGitCommand(argv, envVars);
    if (hit) return hit;
  }

  if (bin === 'pkill' || bin === 'killall') {
    const hit = checkProcessKillCommand(bin, argv);
    if (hit) return hit;
  }

  if (bin === 'rm') {
    const hit = checkRmCommand(argv);
    if (hit) return hit;
  }

  if (bin === 'sleep' || bin === 'gh') {
    const hit = checkPollingCommand(bin, argv);
    if (hit) return hit;
  }

  return null;
}

function checkBashCommandInternal(command, depth = 0) {
  if (typeof command !== 'string' || !command.trim()) {
    return { blocked: false };
  }

  const simpleCommands = parseSimpleCommands(command);
  for (const tokens of simpleCommands) {
    const hit = inspectTokens(tokens, depth);
    if (hit) return hit;
  }
  return { blocked: false };
}

/**
 * Pure check for whether `command` violates any high-risk bash guard rules.
 * @param {string} command
 * @returns {{ blocked: boolean, rule?: string, message?: string }}
 */
export function checkBashCommand(command) {
  return checkBashCommandInternal(command, 0);
}

function parseCliCmd(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cmd') {
      return argv[i + 1] ?? null;
    }
    if (arg.startsWith('--cmd=')) {
      return arg.slice('--cmd='.length);
    }
  }
  return null;
}

function emitHookDecision(decision, reason) {
  const out = reason ? { decision, reason } : { decision };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function extractHookCommand(payload) {
  const args = payload?.toolCall?.args ?? payload?.args ?? payload;
  const candidate = args?.CommandLine ?? args?.commandLine ?? args?.command ?? args?.cmd;
  return typeof candidate === 'string' ? candidate : null;
}

async function runHookMode() {
  if (process.stdin.isTTY) return;
  let raw;
  try {
    raw = await text(process.stdin);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitHookDecision('deny', `[bash-guard:stdin-error] Failed reading PreToolUse stdin: ${msg}`);
    return;
  }
  if (!raw.trim()) {
    emitHookDecision('allow');
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitHookDecision('deny', `[bash-guard:stdin-invalid-json] Failed parsing PreToolUse stdin JSON: ${msg}`);
    return;
  }
  const command = extractHookCommand(payload);
  if (!command) {
    emitHookDecision('allow');
    return;
  }
  const result = checkBashCommand(command);
  if (result.blocked) {
    emitHookDecision('deny', `[bash-guard:${result.rule}] ${result.message}`);
    return;
  }
  emitHookDecision('allow');
}

async function main() {
  const cliCmd = parseCliCmd(process.argv.slice(2));
  if (cliCmd !== null) {
    const result = checkBashCommand(cliCmd);
    if (result.blocked) {
      process.stderr.write(`[bash-guard:${result.rule}] ${result.message}\n`);
      process.exit(2);
    }
    return;
  }
  await runHookMode();
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  await main();
}
