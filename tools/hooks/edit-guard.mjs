#!/usr/bin/env node
/**
 * PreToolUse edit guard for fdbase.
 * Blocks direct hand-edits to generated files and lockfiles, printing the exact regeneration fix.
 *
 * Input modes:
 *   1. PreToolUse stdin JSON: { "tool_input": { "file_path": "..." } } or { "tool_input": { "path": "..." } }
 *   2. CLI flag: node tools/hooks/edit-guard.mjs --path <file>
 *
 * Exit codes:
 *   0 — allowed
 *   2 — blocked (message printed to stderr)
 */

import fs from 'node:fs';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

const PROTECTED_RULES = [
  {
    rule: 'generated-openapi',
    pattern: /(?:^|\/)docs\/openapi\.json$/,
    message:
      'Direct edit to "docs/openapi.json" is blocked because it is generated from Rust utoipa annotations. Fix: edit the server route/schema definitions and run `make openapi`.',
  },
  {
    rule: 'lockfile-cargo',
    pattern: /(?:^|\/)Cargo\.lock$/,
    message:
      'Direct edit to "Cargo.lock" is blocked because it is managed by Cargo. Fix: edit Cargo.toml and run `cargo update` or `cargo check`.',
  },
  {
    rule: 'lockfile-pnpm',
    pattern: /(?:^|\/)(?:(?:apps\/)?web\/)?pnpm-lock\.yaml$/,
    message:
      'Direct edit to "pnpm-lock.yaml" is blocked because it is managed by pnpm. Fix: edit package.json and run `pnpm --dir apps/web install` (or the target app dir).',
  },
  {
    rule: 'lockfile-npm',
    pattern: /(?:^|\/)package-lock\.json$/,
    message:
      'Direct edit to "package-lock.json" is blocked because it is a generated lockfile. Fix: update package.json and regenerate via the package manager instead of hand-editing.',
  },
];

function normalizePath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Pure check for whether `filePath` is a protected generated/lock file.
 * @param {string} filePath
 * @returns {{ blocked: boolean, rule?: string, message?: string }}
 */
export function checkEditPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { blocked: false };
  }
  const normalized = normalizePath(filePath.trim());
  for (const entry of PROTECTED_RULES) {
    if (entry.pattern.test(normalized)) {
      return {
        blocked: true,
        rule: entry.rule,
        message: entry.message,
      };
    }
  }
  return { blocked: false };
}

function parseCliPath(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--path') {
      return argv[i + 1] ?? null;
    }
    if (arg.startsWith('--path=')) {
      return arg.slice('--path='.length);
    }
  }
  return null;
}

async function readStdinPath() {
  if (process.stdin.isTTY) return null;
  let raw;
  try {
    raw = await text(process.stdin);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[edit-guard:stdin-error] Failed reading PreToolUse stdin: ${msg}\n`);
    process.exit(2);
  }
  if (!raw.trim()) return null;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[edit-guard:stdin-invalid-json] Failed parsing PreToolUse stdin JSON: ${msg}\n`);
    process.exit(2);
  }
  const input = payload?.tool_input ?? payload;
  const candidate = input?.file_path ?? input?.path ?? input?.notebook_path;
  return typeof candidate === 'string' ? candidate : null;
}

async function main() {
  const targetPath = parseCliPath(process.argv.slice(2)) ?? (await readStdinPath());
  if (!targetPath) return;

  const result = checkEditPath(targetPath);
  if (result.blocked) {
    process.stderr.write(`[edit-guard:${result.rule}] ${result.message}\n`);
    process.exit(2);
  }
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  await main();
}
