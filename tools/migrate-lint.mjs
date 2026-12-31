#!/usr/bin/env node
/**
 * Expand-only PG17 migration lint for fdbase.
 * Enforces non-destructive migrations, sequential filename hygiene, and idempotent DDL.
 * Zero external dependencies — pure Node 20+ ESM.
 *
 * Usage:
 *   node tools/migrate-lint.mjs [migrations-dir]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATION_FILENAME_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const ALLOW_DESTRUCTIVE_RE = /--\s*migrate-lint:allow-destructive\s+reason\s*:\s*\S+/i;
const ALLOW_NON_IDEMPOTENT_RE = /--\s*migrate-lint:allow-non-idempotent\s+reason\s*:\s*\S+/i;

const DESTRUCTIVE_PATTERNS = [
  {
    kind: 'DROP COLUMN',
    re: /\bDROP\s+COLUMN\b/gi,
  },
  {
    kind: 'DROP TABLE',
    re: /\bDROP\s+TABLE\b/gi,
  },
  {
    kind: 'TRUNCATE',
    re: /\bTRUNCATE\b/gi,
  },
  {
    kind: 'ALTER COLUMN ... TYPE',
    re: /\bALTER\s+COLUMN\s+(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s+(?:SET\s+DATA\s+)?TYPE\b/gi,
  },
];

const CREATE_TABLE_RE =
  /\bCREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\b(\s+IF\s+NOT\s+EXISTS\b)?/gi;

const CREATE_INDEX_RE =
  /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?:\s+CONCURRENTLY\b)?(\s+IF\s+NOT\s+EXISTS\b)?/gi;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * Masks SQL `--` line comments and `/* ... *\/` block comments with spaces
 * while preserving newline positions for exact line numbers.
 */
function maskSqlComments(content) {
  let out = '';
  let i = 0;
  let inSingleQuote = false;

  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1];

    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingleQuote = false;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      while (i < content.length && content[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
        out += content[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < content.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (content[i] === '\n') line += 1;
  }
  return line;
}

/**
 * Checks whether an allow-annotation comment appears on the matched line,
 * the immediately preceding line, or directly above the enclosing SQL statement.
 */
function hasAllowAnnotation(rawLines, masked, matchIndex, allowRe) {
  const lineIdx = lineNumberAt(masked, matchIndex) - 1;
  if (allowRe.test(rawLines[lineIdx] ?? '')) return true;
  if (lineIdx > 0 && allowRe.test(rawLines[lineIdx - 1] ?? '')) return true;

  // Also allow annotating directly above a multi-line statement (e.g. above ALTER TABLE).
  const prevSemi = masked.lastIndexOf(';', matchIndex);
  const stmtSlice = masked.slice(prevSemi + 1, matchIndex);
  const firstNonWs = stmtSlice.search(/\S/);
  if (firstNonWs !== -1) {
    const stmtStartLineIdx = lineNumberAt(masked, prevSemi + 1 + firstNonWs) - 1;
    if (stmtStartLineIdx > 0 && allowRe.test(rawLines[stmtStartLineIdx - 1] ?? '')) {
      return true;
    }
  }
  return false;
}

/**
 * Lints a single SQL migration file for filename hygiene, destructive statements, and idempotent DDL.
 */
export function lintMigrationFile(filePath, content) {
  const relPath = toPosix(filePath);
  const baseName = path.basename(relPath);
  const findings = [];

  // Rule 2 (per-file): Filename hygiene
  if (!MIGRATION_FILENAME_RE.test(baseName)) {
    findings.push({
      rule: 'migrate-filename',
      file: relPath,
      line: 1,
      message: `Migration filename "${baseName}" does not match "^\\d{4}_[a-z0-9_]+\\.sql$". Fix: rename to a 4-digit zero-padded snake_case filename (e.g., "0012_feature_name.sql").`,
    });
  }

  const rawLines = content.split(/\r?\n/);
  const masked = maskSqlComments(content);

  // Rule 1: No bare destructive statements
  for (const { kind, re } of DESTRUCTIVE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      if (hasAllowAnnotation(rawLines, masked, m.index, ALLOW_DESTRUCTIVE_RE)) {
        continue;
      }
      findings.push({
        rule: 'migrate-no-destructive',
        file: relPath,
        line: lineNumberAt(masked, m.index),
        statement: kind,
        message: `Bare destructive SQL statement "${kind}" is forbidden under expand-only PG17 migration discipline. Fix: use an expand-only migration, or if genuinely unavoidable, add "-- migrate-lint:allow-destructive reason: <why>" on the same or preceding line.`,
      });
    }
  }

  // Rule 3: Idempotent DDL (CREATE TABLE / CREATE [UNIQUE] INDEX must include IF NOT EXISTS)
  CREATE_TABLE_RE.lastIndex = 0;
  let m;
  while ((m = CREATE_TABLE_RE.exec(masked)) !== null) {
    if (m[1]) continue;
    if (hasAllowAnnotation(rawLines, masked, m.index, ALLOW_NON_IDEMPOTENT_RE)) {
      continue;
    }
    findings.push({
      rule: 'migrate-idempotent-ddl',
      file: relPath,
      line: lineNumberAt(masked, m.index),
      message: `Non-idempotent "CREATE TABLE" without "IF NOT EXISTS". Fix: write "CREATE TABLE IF NOT EXISTS ..." (or annotate with "-- migrate-lint:allow-non-idempotent reason: <why>").`,
    });
  }

  CREATE_INDEX_RE.lastIndex = 0;
  while ((m = CREATE_INDEX_RE.exec(masked)) !== null) {
    if (m[1]) continue;
    if (hasAllowAnnotation(rawLines, masked, m.index, ALLOW_NON_IDEMPOTENT_RE)) {
      continue;
    }
    findings.push({
      rule: 'migrate-idempotent-ddl',
      file: relPath,
      line: lineNumberAt(masked, m.index),
      message: `Non-idempotent "CREATE INDEX" without "IF NOT EXISTS". Fix: write "CREATE [UNIQUE] INDEX IF NOT EXISTS ..." (or annotate with "-- migrate-lint:allow-non-idempotent reason: <why>").`,
    });
  }

  return findings;
}

/**
 * Lints all `*.sql` migrations in `migrationsDir`, including duplicate numeric prefix detection.
 */
export function lintMigrationsDir(migrationsDir, { rootDir = process.cwd() } = {}) {
  if (!fs.existsSync(migrationsDir)) return [];

  const entries = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.sql'))
    .map((e) => e.name)
    .sort();

  const findings = [];
  /** @type {Map<string, string>} */
  const seenPrefixes = new Map();

  for (const name of entries) {
    const fullPath = path.join(migrationsDir, name);
    const relPath = toPosix(path.relative(rootDir, fullPath) || name);
    const displayPath = relPath.startsWith('..') ? toPosix(path.join(path.basename(migrationsDir), name)) : relPath;

    const prefixMatch = /^(\d{4})_/.exec(name);
    if (prefixMatch) {
      const prefix = prefixMatch[1];
      if (seenPrefixes.has(prefix)) {
        findings.push({
          rule: 'migrate-unique-prefix',
          file: displayPath,
          line: 1,
          message: `Duplicate migration numeric prefix "${prefix}" (conflicts with "${seenPrefixes.get(prefix)}"). Fix: renumber "${name}" to the next unused 4-digit sequential prefix.`,
        });
      } else {
        seenPrefixes.set(prefix, name);
      }
    }

    const content = fs.readFileSync(fullPath, 'utf8');
    findings.push(...lintMigrationFile(displayPath, content));
  }

  return findings;
}

function main() {
  const targetDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(process.cwd(), 'server', 'migrations');
  const started = performance.now();
  const findings = lintMigrationsDir(targetDir);
  const elapsedMs = Math.round(performance.now() - started);

  if (findings.length === 0) {
    console.log(`migrate-lint: ok (${elapsedMs}ms)`);
    return;
  }

  for (const f of findings) {
    console.error(`[${f.rule}] ${f.file}:${f.line} — ${f.message}`);
  }
  console.error(
    `\nmigrate-lint failed with ${findings.length} violation(s) (${elapsedMs}ms).`,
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
