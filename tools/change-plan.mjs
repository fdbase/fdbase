#!/usr/bin/env node
/**
 * Fast diff-based change planner for fdbase (fast-dev stage).
 *
 * Classifies the current diff into `docs`, `tiny`, `standard`, or `full`,
 * checks the 1,500 effective-line diff budget, and prints the minimal fast
 * verification commands and affected documentation reminders.
 *
 * Usage:
 *   node tools/change-plan.mjs [--base <git-ref>] [--json]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectChangedFiles } from './smart-test.mjs';

const DEFAULT_MAX_LINES = 1500;
const TINY_MAX_FILES = 2;
const TINY_MAX_LINES = 40;
const FULL_LINE_THRESHOLD = 500;

const HIGH_RISK_PREFIXES = [
  'server/migrations/',
  'server/crates/fdbase-proto/',
  'server/crates/fdbase-core/',
  'server/crates/fdbase-platform/',
  'server/Cargo.toml',
  'plugins/Cargo.toml',
  '.github/workflows/',
  '.githooks/',
];

function toPosix(p) {
  return String(p || '').split(path.sep).join('/');
}

function isDocOrTestPath(p) {
  return (
    p.endsWith('.md') ||
    p.startsWith('docs/') ||
    p.includes('/tests/') ||
    /_test\.rs$/.test(p) ||
    /-test\.(?:mjs|js|py)$/.test(p) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p)
  );
}

/**
 * Pure planner for changed files and diff metrics.
 */
export function planChange(
  changedFiles,
  { effectiveLines = 0, maxLines = DEFAULT_MAX_LINES, largestFiles = [] } = {},
) {
  const files = [...new Set(changedFiles.map(toPosix))].sort();
  const nonDocFiles = files.filter((f) => !f.endsWith('.md'));
  const reasons = [];

  let tier = 'standard';
  if (files.length === 0 || nonDocFiles.length === 0) {
    tier = 'docs';
    reasons.push(files.length === 0 ? 'no changed files detected' : 'documentation-only change');
  } else {
    const highRiskHits = nonDocFiles.filter((f) =>
      HIGH_RISK_PREFIXES.some((prefix) => f === prefix || f.startsWith(prefix)),
    );
    if (highRiskHits.length > 0) {
      tier = 'full';
      reasons.push(`touches high-impact paths: ${highRiskHits.slice(0, 3).join(', ')}`);
    } else if (effectiveLines > FULL_LINE_THRESHOLD) {
      tier = 'full';
      reasons.push(`effective code diff (${effectiveLines} lines) exceeds ${FULL_LINE_THRESHOLD}`);
    } else if (nonDocFiles.length <= TINY_MAX_FILES && effectiveLines <= TINY_MAX_LINES) {
      tier = 'tiny';
      reasons.push(`<= ${TINY_MAX_FILES} code files and <= ${TINY_MAX_LINES} effective lines`);
    } else {
      tier = 'standard';
      reasons.push(`${nonDocFiles.length} non-doc file(s), ${effectiveLines} effective line(s)`);
    }
  }

  const size = {
    lines: effectiveLines,
    limit: maxLines,
    over: effectiveLines > maxLines,
    largest: largestFiles.slice(0, 5),
  };

  const recommendedCommands = [];
  if (tier === 'docs') {
    recommendedCommands.push('make lint-repo');
  } else {
    recommendedCommands.push('make smart-fast');
  }

  const docsCheck = [];
  if (files.some((f) => f.startsWith('server/crates/fdbase-server/src/routes/'))) {
    docsCheck.push('docs/openapi.json (run `make openapi` if HTTP routes/schemas changed)');
  }
  if (files.includes('AGENTS.md')) {
    docsCheck.push('docs/DECISIONS.md (append decision before altering AGENTS.md constitution)');
  }
  if (files.some((f) => f.startsWith('server/'))) {
    docsCheck.push('server/crates/AGENTS.md');
  }
  if (files.some((f) => f.startsWith('apps/web/'))) {
    docsCheck.push('apps/web/AGENTS.md');
  }
  if (files.some((f) => f.startsWith('apps/NSH/'))) {
    docsCheck.push('apps/NSH/AGENTS.md');
  }
  if (files.some((f) => f.startsWith('plugins/'))) {
    docsCheck.push('plugins/AGENTS.md');
  }

  const worktreeRecommended = tier !== 'docs' && tier !== 'tiny';
  const landingHint = size.over
    ? `Diff exceeds ${maxLines} effective lines; split into smaller mergeable slices before landing.`
    : worktreeRecommended
      ? 'Develop in an isolated worktree (`dotbox wt add fdbase <slug>`) and land via `dotbox wt land fdbase <slug>`.'
      : 'Small or docs-only change: fast lint check and direct trunk landing is acceptable.';

  return {
    tier,
    reasons,
    worktreeRecommended,
    size,
    changedCount: files.length,
    recommendedCommands,
    docsCheck: [...new Set(docsCheck)],
    landingHint,
  };
}

function measureDiffLines(rootDir, baseRef) {
  const counts = [];
  let total = 0;

  try {
    const targetRef = baseRef || 'HEAD';
    const out = execFileSync('git', ['diff', '--numstat', targetRef], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const line of out.split('\n')) {
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const add = Number(parts[0]);
      const del = Number(parts[1]);
      const rel = toPosix(parts[2]);
      if (!Number.isFinite(add) || !Number.isFinite(del) || isDocOrTestPath(rel)) continue;
      const n = add + del;
      total += n;
      counts.push({ file: rel, lines: n });
    }
  } catch {
    // Fall back to zero diff lines if git ref is unavailable.
  }

  counts.sort((a, b) => b.lines - a.lines);
  return {
    effectiveLines: total,
    largestFiles: counts.slice(0, 5).map((c) => `${c.file} (${c.lines})`),
  };
}

function parseCliArgs(argv) {
  let base = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base' && argv[i + 1]) {
      base = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length);
    } else if (arg === '--json') {
      json = true;
    }
  }
  return { base, json };
}

function collectFilesSinceBase(rootDir, base) {
  const set = new Set(detectChangedFiles(rootDir));
  if (base) {
    try {
      const out = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for (const ln of out.split('\n')) {
        const trimmed = ln.trim();
        if (trimmed) set.add(toPosix(trimmed));
      }
    } catch {
      // Ignore invalid base ref; local working-tree files still apply.
    }
  }
  return [...set].sort();
}

function main() {
  const { base, json } = parseCliArgs(process.argv.slice(2));
  const rootDir = process.cwd();
  const files = collectFilesSinceBase(rootDir, base);
  const { effectiveLines, largestFiles } = measureDiffLines(rootDir, base);
  const plan = planChange(files, { effectiveLines, largestFiles });

  if (json) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  console.log(`change-plan: tier=${plan.tier} files=${plan.changedCount} effective_lines=${plan.size.lines}/${plan.size.limit}`);
  console.log(`  reasons:  ${plan.reasons.join('; ')}`);
  console.log(`  commands: ${plan.recommendedCommands.join(' && ')}`);
  if (plan.docsCheck.length > 0) {
    console.log(`  docs:     ${plan.docsCheck.join(', ')}`);
  }
  console.log(`  next:     ${plan.landingHint}`);
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
