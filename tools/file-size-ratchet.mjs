#!/usr/bin/env node
/**
 * Rust production file-size ratchet for fdbase.
 * Enforces `prodLines <= 900` across server/crates/<pkg>/src/**\/*.rs and server/bins/<pkg>/src/**\/*.rs,
 * with shrink-only legacy baselines for pre-existing non-T25 files only.
 * Zero external dependencies — pure Node 20+ ESM.
 *
 * Usage:
 *   node tools/file-size-ratchet.mjs
 *   node tools/file-size-ratchet.mjs --max-lines 900
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_PROD_LINES = 900;

/**
 * Vendored third-party upstream Rust sources (ADR-0007 §2) are excluded from the
 * 900-line file-size ratchet. FDBase-authored `src/bridge/` and `src/lib.rs` inside
 * `fdbase-agent-zeroclaw` remain strictly enforced at <= 900 prod lines.
 */
export const VENDORED_UPSTREAM_PREFIXES = Object.freeze([
  'server/crates/fdbase-agent-zeroclaw/src/upstream/',
]);

/**
 * Shrink-only legacy caps for pre-existing >900-line non-T25 Rust files.
 * STRICTLY ZERO exemptions for fdbase-mod-chat, fdbase-mod-tables, fdbase-mod-kb,
 * or server/crates/fdbase-core/src/gateway*.
 */
export const LEGACY_BASELINES = Object.freeze({
  'server/crates/fdbase-platform/src/jobs.rs': 1222,
  'server/crates/fdbase-core/src/auth.rs': 1212,
  'server/crates/fdbase-core/src/oidc.rs': 1108,
  'server/crates/fdbase-platform/src/webhooks.rs': 1097,
  'server/crates/fdbase-ext/src/mcp.rs': 1075,
  'server/crates/fdbase-ext/src/wire.rs': 1011,
  'server/crates/fdbase-server/src/routes/tables.rs': 926,
});

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * Counts production lines in a Rust source file: all lines before the first
 * top-level `#[cfg(test)]` block, excluding trailing blank-only lines.
 */
export function countRustProdLines(content) {
  if (!content) return 0;
  const lines = content.split(/\r?\n/);
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^#\[cfg\(test\)\]/.test(lines[i])) {
      cut = i;
      break;
    }
  }
  let end = cut;
  while (end > 0 && lines[end - 1].trim() === '') {
    end -= 1;
  }
  return end;
}

function collectRustSourceFiles(rootDir) {
  const results = [];

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.rs')) {
        results.push(full);
      }
    }
  }

  for (const parent of ['server/crates', 'server/bins']) {
    const parentDir = path.join(rootDir, parent);
    if (!fs.existsSync(parentDir)) continue;
    for (const pkg of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      walk(path.join(parentDir, pkg.name, 'src'));
    }
  }

  return results.sort();
}

/**
 * Checks all Rust production files in `server/crates/*\/src/**\/*.rs` and `server/bins/*\/src/**\/*.rs`
 * against `maxProdLines` (default 900) and shrink-only `baselines`.
 */
export function lintFileSizeRatchet({
  rootDir = process.cwd(),
  maxProdLines = DEFAULT_MAX_PROD_LINES,
  baselines = LEGACY_BASELINES,
} = {}) {
  const files = collectRustSourceFiles(rootDir);
  const findings = [];

  for (const fullPath of files) {
    const relPath = toPosix(path.relative(rootDir, fullPath));
    if (VENDORED_UPSTREAM_PREFIXES.some((prefix) => relPath.startsWith(prefix))) {
      continue;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    const prodLines = countRustProdLines(content);

    const legacyCap = Object.prototype.hasOwnProperty.call(baselines, relPath)
      ? baselines[relPath]
      : null;
    const effectiveCap =
      legacyCap !== null && legacyCap > maxProdLines ? legacyCap : maxProdLines;

    if (prodLines > effectiveCap) {
      const isLegacy = legacyCap !== null && legacyCap > maxProdLines;
      findings.push({
        rule: 'file-size-ratchet',
        file: relPath,
        line: effectiveCap + 1,
        prodLines,
        limit: effectiveCap,
        message: isLegacy
          ? `Legacy file "${relPath}" grew to ${prodLines} prod lines (shrink-only baseline: <= ${effectiveCap}, global target: <= ${maxProdLines}). Fix: split new logic into a focused sub-module and shrink this file instead of raising the baseline.`
          : `Rust file "${relPath}" has ${prodLines} prod lines (limit: <= ${maxProdLines}). Fix: split this file into cohesive sub-modules so production code stays <= ${maxProdLines} lines.`,
      });
    }
  }

  return findings;
}

function parseCliArgs(argv) {
  let maxProdLines = DEFAULT_MAX_PROD_LINES;
  let strictRefactored = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--strict-refactored') {
      strictRefactored = true;
    } else if (arg === '--max-lines' && argv[i + 1]) {
      maxProdLines = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--max-lines=')) {
      maxProdLines = Number(arg.slice('--max-lines='.length));
    }
  }
  return { maxProdLines, strictRefactored };
}

function main() {
  const { maxProdLines, strictRefactored } = parseCliArgs(process.argv.slice(2));
  const started = performance.now();
  const findings = lintFileSizeRatchet({
    rootDir: process.cwd(),
    maxProdLines,
    baselines: strictRefactored ? {} : LEGACY_BASELINES,
  });
  const elapsedMs = Math.round(performance.now() - started);

  if (findings.length === 0) {
    console.log(`file-size-ratchet: ok (<= ${maxProdLines} prod lines, ${elapsedMs}ms)`);
    return;
  }

  for (const f of findings) {
    console.error(`[${f.rule}] ${f.file}:${f.line} — ${f.message}`);
  }
  console.error(
    `\nfile-size-ratchet failed with ${findings.length} violation(s) (${elapsedMs}ms).`,
  );
  process.exit(1);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) &&
  !process.env.NODE_TEST_CONTEXT;
if (isMain) {
  main();
}
