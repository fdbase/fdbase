#!/usr/bin/env node
/**
 * Automatic diff-scoped test selector for fdbase (Rule 17).
 *
 * Usage:
 *   node tools/smart-test.mjs                 # Inspect git diff + untracked files and run minimal gates
 *   node tools/smart-test.mjs --files a,b,c   # Plan/run gates for explicit comma-separated file list
 *   node tools/smart-test.mjs --dry-run       # Print planned gates without executing
 *   node tools/smart-test.mjs --no-cache      # Ignore pass stamp and re-run all planned gates
 *   node tools/smart-test.mjs --no-queue      # Bypass heavy work-queue serialization
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runGate } from './run-gate.mjs';
import { withHeavySlot } from './work-queue.mjs';

const GLOBAL_RUST_ROOT_FILES = new Set([
  'server/Cargo.toml',
  'server/Cargo.lock',
  'server/rustfmt.toml',
  'server/clippy.toml',
]);

const GLOBAL_RUST_PREFIXES = [
  'server/crates/fdbase-proto/',
  'server/crates/fdbase-platform/',
  'server/crates/fdbase-core/',
  'server/migrations/',
  'server/bins/',
];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

export function isHeavyGate(name) {
  return (
    name.startsWith('cargo-clippy-') ||
    name.startsWith('cargo-test-') ||
    name === 'plugins-clippy' ||
    name === 'plugins-test' ||
    name === 'web-build' ||
    name === 'desktop-fast' ||
    name === 'ios-fast' ||
    name === 'site-fast'
  );
}

export function discoverToolTests(rootDir) {
  const toolsDir = path.join(rootDir, 'tools');
  if (!fs.existsSync(toolsDir)) return [];

  const found = [];
  for (const name of fs.readdirSync(toolsDir)) {
    if (
      (name.endsWith('-test.mjs') && name !== 'smart-test.mjs') ||
      name.endsWith('-test.py')
    ) {
      found.push(`tools/${name}`);
    }
  }

  const hooksDir = path.join(toolsDir, 'hooks');
  if (fs.existsSync(hooksDir) && fs.statSync(hooksDir).isDirectory()) {
    for (const name of fs.readdirSync(hooksDir)) {
      if (name.endsWith('-test.mjs')) {
        found.push(`tools/hooks/${name}`);
      }
    }
  }

  return found.sort();
}

export function discoverScriptTests(rootDir) {
  const scriptsDir = path.join(rootDir, 'scripts');
  if (!fs.existsSync(scriptsDir)) return [];

  const found = [];
  for (const name of fs.readdirSync(scriptsDir)) {
    if (name.endsWith('.test.mjs')) {
      found.push(`scripts/${name}`);
    }
  }
  return found.sort();
}

export function detectChangedFiles(rootDir = process.cwd()) {
  const files = new Set();

  const runGit = (args) => {
    try {
      const out = execFileSync('git', args, {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for (const line of out.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) files.add(toPosix(trimmed));
      }
    } catch {
      // Ignore when git ref (e.g. HEAD on unborn repo) is unavailable.
    }
  };

  runGit(['diff', '--name-only', 'HEAD']);
  runGit(['diff', '--cached', '--name-only']);
  runGit(['ls-files', '--others', '--exclude-standard']);

  return [...files]
    .filter((f) => !f.startsWith('.gemini-task/') && !f.startsWith('.gemini-swarm/'))
    .sort();
}

export function planGates(changedFiles, { toolTestFiles = null, scriptTestFiles = null } = {}) {
  const normalized = changedFiles.map(toPosix);

  /** @type {Array<{ name: string, cmd: string, args: string[], cwd?: string }>} */
  const gates = [
    { name: 'repo-lint', cmd: 'node', args: ['tools/repo-lint.mjs'] },
  ];

  let hasTools = false;
  let hasScripts = false;
  let hasApiClientContract = false;
  let hasWeb = false;
  let hasPlugins = false;
  let hasDesktop = false;
  let hasIos = false;
  let hasSite = false;
  let hasGlobalRust = false;
  const changedCrates = new Set();

  for (const file of normalized) {
    if (file.endsWith('.md')) continue;
    if (file.startsWith('tools/')) {
      hasTools = true;
    } else if (file.startsWith('scripts/')) {
      hasScripts = true;
    }
    if (
      file === 'docs/openapi.json' ||
      file === 'tools/generate-api-client.mjs' ||
      file.startsWith('packages/api-client/')
    ) {
      hasApiClientContract = true;
    }
    if (file.startsWith('apps/web/')) {
      hasWeb = true;
    } else if (file.startsWith('apps/NSH/')) {
      hasDesktop = true;
    } else if (file.startsWith('apps/ios/')) {
      hasIos = true;
    } else if (file.startsWith('plugins/')) {
      hasPlugins = true;
    } else if (file.startsWith('site/')) {
      hasSite = true;
    }
    if (
      GLOBAL_RUST_ROOT_FILES.has(file) ||
      GLOBAL_RUST_PREFIXES.some((prefix) => file.startsWith(prefix))
    ) {
      hasGlobalRust = true;
    } else {
      const crateMatch = /^server\/crates\/([^/]+)\//.exec(file);
      if (crateMatch) {
        changedCrates.add(crateMatch[1]);
      }
    }
  }

  if (hasTools) {
    const provided = Array.isArray(toolTestFiles) ? toolTestFiles : [];
    const nodeTests = provided.filter((f) => f.endsWith('.mjs'));
    const pyTests = provided.filter((f) => f.endsWith('.py'));

    if (nodeTests.length > 0 || provided.length === 0) {
      const tests = nodeTests.length > 0 ? nodeTests : ['tools/*-test.mjs'];
      gates.push({ name: 'test-tools', cmd: 'node', args: ['--test', ...tests] });
    }
    for (const pyTest of pyTests) {
      const base = path.basename(pyTest, '.py');
      gates.push({
        name: pyTests.length === 1 ? 'test-tools-py' : `test-tools-py-${base}`,
        cmd: 'python3',
        args: [pyTest],
      });
    }
  }

  if (hasScripts) {
    const provided = Array.isArray(scriptTestFiles) ? scriptTestFiles : [];
    const tests = provided.length > 0 ? provided : ['scripts/*.test.mjs'];
    gates.push({ name: 'scripts-test', cmd: 'node', args: ['--test', ...tests] });
  }

  if (hasApiClientContract) {
    gates.push({
      name: 'api-client-check',
      cmd: 'node',
      args: ['tools/generate-api-client.mjs', '--check'],
    });
  }

  if (hasGlobalRust) {
    gates.push({ name: 'cargo-fmt', cmd: 'cargo', args: ['fmt', '--all', '--check'], cwd: 'server' });
    gates.push({
      name: 'cargo-clippy-workspace',
      cmd: 'cargo',
      args: ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'],
      cwd: 'server',
    });
    gates.push({
      name: 'cargo-test-workspace',
      cmd: 'cargo',
      args: ['test', '--workspace'],
      cwd: 'server',
    });
  } else if (changedCrates.size > 0) {
    gates.push({ name: 'cargo-fmt', cmd: 'cargo', args: ['fmt', '--all', '--check'], cwd: 'server' });
    for (const pkg of [...changedCrates].sort()) {
      gates.push({
        name: `cargo-clippy-${pkg}`,
        cmd: 'cargo',
        args: ['clippy', '-p', pkg, '--all-targets', '--', '-D', 'warnings'],
        cwd: 'server',
      });
      gates.push({
        name: `cargo-test-${pkg}`,
        cmd: 'cargo',
        args: ['test', '-p', pkg],
        cwd: 'server',
      });
    }
  }

  if (hasPlugins) {
    gates.push({
      name: 'plugins-fmt',
      cmd: 'cargo',
      args: ['fmt', '--all', '--check'],
      cwd: 'plugins',
    });
    gates.push({
      name: 'plugins-clippy',
      cmd: 'cargo',
      args: ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'],
      cwd: 'plugins',
    });
    gates.push({
      name: 'plugins-test',
      cmd: 'cargo',
      args: ['test', '--workspace'],
      cwd: 'plugins',
    });
    gates.push({
      name: 'plugins-registry-test',
      cmd: 'python3',
      args: ['-m', 'unittest', 'discover', '-s', 'plugins/registry/scripts'],
    });
  }

  if (hasWeb) {
    gates.push({
      name: 'web-typecheck',
      cmd: 'pnpm',
      args: ['--dir', 'apps/web', 'typecheck'],
    });
    gates.push({
      name: 'web-lint',
      cmd: 'pnpm',
      args: ['--dir', 'apps/web', 'lint'],
    });
    gates.push({
      name: 'web-test',
      cmd: 'pnpm',
      args: ['--dir', 'apps/web', 'exec', 'vitest', 'run'],
    });
    gates.push({
      name: 'web-build',
      cmd: 'pnpm',
      args: ['--dir', 'apps/web', 'build'],
    });
  }

  if (hasDesktop) {
    gates.push({
      name: 'desktop-fast',
      cmd: 'make',
      args: ['-C', 'apps/NSH', 'fast'],
    });
  }

  if (hasIos) {
    gates.push({
      name: 'ios-fast',
      cmd: 'make',
      args: ['-C', 'apps/ios', 'fast'],
    });
    gates.push({
      name: 'ios-constitution',
      cmd: 'python3',
      args: ['apps/ios/scripts/check-ios-constitution.py'],
    });
    gates.push({
      name: 'ios-openapi-parity',
      cmd: 'python3',
      args: ['apps/ios/scripts/check-ios-openapi-parity.py'],
    });
  }

  if (hasSite) {
    gates.push({
      name: 'site-fast',
      cmd: 'make',
      args: ['-C', 'site', 'fast'],
    });
  }

  return gates;
}

export function resolveStampPath(rootDir = process.cwd()) {
  try {
    const gitDirRaw = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (gitDirRaw) {
      return path.resolve(rootDir, gitDirRaw, 'fdbase-smart-test-stamp.json');
    }
  } catch {
    // Fallback to OS temp dir outside git repositories.
  }
  const repoHash = crypto.createHash('sha256').update(path.resolve(rootDir)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `fdbase-smart-test-stamp-${repoHash}.json`);
}

export function computeWorktreeStamp(rootDir, changedFiles, gates = []) {
  const hash = crypto.createHash('sha256');
  let head = 'UNBORN';
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    // Unborn or non-git directory.
  }
  hash.update(`HEAD:${head}\n`);

  for (const gate of gates) {
    hash.update(`GATE:${gate.name}:${gate.cwd || '.'}:${gate.cmd}:${gate.args.join(' ')}\n`);
  }

  for (const rel of [...changedFiles].map(toPosix).sort()) {
    hash.update(`FILE:${rel}\n`);
    const abs = path.join(rootDir, rel);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        hash.update(`LINK:${fs.readlinkSync(abs)}\n`);
      } else if (stat.isFile()) {
        hash.update(fs.readFileSync(abs));
        hash.update('\n');
      } else {
        hash.update('NONFILE\n');
      }
    } catch {
      hash.update('MISSING\n');
    }
  }

  return hash.digest('hex');
}

export function readStamp(stampPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    if (parsed && typeof parsed.fingerprint === 'string') return parsed;
  } catch {
    // Missing or malformed stamp.
  }
  return null;
}

export function writeStamp(stampPath, stamp) {
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
}

export function parseCliArgs(argv) {
  let filesArg = null;
  let dryRun = false;
  let noCache = false;
  let noQueue = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--no-cache') {
      noCache = true;
    } else if (arg === '--no-queue') {
      noQueue = true;
    } else if (arg === '--files') {
      filesArg = argv[i + 1] ?? '';
      i += 1;
    } else if (arg.startsWith('--files=')) {
      filesArg = arg.slice('--files='.length);
    }
  }
  const files =
    filesArg === null
      ? null
      : filesArg
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  return { files, dryRun, noCache, noQueue };
}

export async function runSmartTest({
  rootDir = process.cwd(),
  files = null,
  dryRun = false,
  noCache = false,
  noQueue = false,
  stampPath = null,
  queueDir = undefined,
  slots = undefined,
  gateRunner = runGate,
  stdout = console.log,
  stderr = console.error,
} = {}) {
  const changed = files ?? detectChangedFiles(rootDir);
  const toolTestFiles = discoverToolTests(rootDir);
  const scriptTestFiles = discoverScriptTests(rootDir);
  const gates = planGates(changed, { toolTestFiles, scriptTestFiles });

  if (dryRun) {
    for (const gate of gates) {
      const tag = isHeavyGate(gate.name) && !noQueue ? 'PLAN/HEAVY' : 'PLAN';
      const cwdSuffix = gate.cwd ? ` (cwd=${gate.cwd})` : '';
      stdout(`[${tag}] ${gate.name}: ${gate.cmd} ${gate.args.join(' ')}${cwdSuffix}`);
    }
    return { exitCode: 0, cached: false, gates };
  }

  const effectiveStampPath = stampPath || resolveStampPath(rootDir);
  const fingerprint = computeWorktreeStamp(rootDir, changed, gates);

  if (!noCache) {
    const existing = readStamp(effectiveStampPath);
    if (existing && existing.status === 'pass' && existing.fingerprint === fingerprint) {
      stdout(
        `[CACHE] smart-test: unchanged (${fingerprint.slice(0, 12)}), skipping ${gates.length} gate(s)`,
      );
      return { exitCode: 0, cached: true, gates, fingerprint };
    }
  }

  for (const gate of gates) {
    const execute = () =>
      gateRunner({
        name: gate.name,
        cmd: gate.cmd,
        args: gate.args,
        cwd: gate.cwd ? path.join(rootDir, gate.cwd) : rootDir,
      });

    const result =
      !noQueue && isHeavyGate(gate.name)
        ? await withHeavySlot(gate.name, execute, { queueDir, slots })
        : await execute();

    if (result.exitCode === 0) {
      stdout(result.summary);
      continue;
    }

    stderr(result.summary);
    for (const line of result.tailLines || []) {
      stderr(line);
    }
    return { exitCode: result.exitCode, cached: false, gates, failedGate: gate.name };
  }

  writeStamp(effectiveStampPath, {
    fingerprint,
    status: 'pass',
    passedAt: new Date().toISOString(),
    gates: gates.map((g) => g.name),
  });

  return { exitCode: 0, cached: false, gates, fingerprint };
}

async function main() {
  const { files, dryRun, noCache, noQueue } = parseCliArgs(process.argv.slice(2));
  const res = await runSmartTest({
    rootDir: process.cwd(),
    files,
    dryRun,
    noCache,
    noQueue,
  });
  if (res.exitCode !== 0) {
    process.exit(res.exitCode);
  }
}

const isMain =
  !process.execArgv.includes('--test') &&
  !process.env.NODE_TEST_CONTEXT &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await main();
}
