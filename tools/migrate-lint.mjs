#!/usr/bin/env node
/**
 * Expand-only PG17 migration lint for fdbase.
 * Enforces non-destructive migrations, lock-safe DDL, sequential filename hygiene,
 * PostgreSQL dollar-quote handling, and idempotent DDL.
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

/**
 * Historical migrations <= 0040 are grandfathered for the newly added lock-risk
 * and expanded destructive rules (`RENAME`, `SET NOT NULL`, `DROP CONSTRAINT`,
 * `DROP INDEX` without `CONCURRENTLY`, and `ADD CONSTRAINT ... CHECK` without
 * `NOT VALID`). All migrations >= 0041 enforce the full ruleset strictly.
 */
export const EXPANDED_RULES_MIN_PREFIX = 41;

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

const EXPANDED_DESTRUCTIVE_PATTERNS = [
  {
    rule: 'migrate-no-destructive',
    kind: 'RENAME',
    re: /\bRENAME\s+(?:COLUMN|TO|CONSTRAINT|VALUE)\b/gi,
    fix: 'use expand-and-contract (add the new column/table/constraint and backfill) instead of RENAME, or annotate with "-- migrate-lint:allow-destructive reason: <why>".',
  },
  {
    rule: 'migrate-no-destructive',
    kind: 'DROP CONSTRAINT',
    re: /\bDROP\s+CONSTRAINT\b/gi,
    fix: 'avoid dropping constraints in-place under expand-only discipline, or if expanding a CHECK constraint, annotate with "-- migrate-lint:allow-destructive reason: <why>".',
  },
  {
    rule: 'migrate-lock-risk',
    kind: 'SET NOT NULL',
    re: /\bSET\s+NOT\s+NULL\b/gi,
    fix: 'add a CHECK (col IS NOT NULL) NOT VALID constraint followed by VALIDATE CONSTRAINT to avoid an ACCESS EXCLUSIVE full-table scan, or annotate with "-- migrate-lint:allow-destructive reason: <why>".',
  },
  {
    rule: 'migrate-lock-risk',
    kind: 'DROP INDEX (without CONCURRENTLY)',
    re: /\bDROP\s+INDEX\b(?!\s+CONCURRENTLY\b)/gi,
    fix: 'use "DROP INDEX CONCURRENTLY IF EXISTS ..." to avoid taking an ACCESS EXCLUSIVE lock on writes, or annotate with "-- migrate-lint:allow-destructive reason: <why>".',
  },
];

const ADD_CHECK_CONSTRAINT_RE =
  /\bADD\s+CONSTRAINT\s+(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)\s+CHECK\s*\(/gi;

const CREATE_TABLE_RE =
  /\bCREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\b(\s+IF\s+NOT\s+EXISTS\b)?/gi;

const CREATE_INDEX_RE =
  /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?:\s+CONCURRENTLY\b)?(\s+IF\s+NOT\s+EXISTS\b)?/gi;

const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;
const CODE_BLOCK_PREFIX_RE =
  /(?:\bDO(?:\s+LANGUAGE\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?|\bAS)\s*$/i;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * Masks SQL `--` line comments and `/* ... *\/` block comments inside a PL/pgSQL
 * code body (`DO $$ ... $$` or `AS $$ ... $$`) while preserving newline positions
 * and isolating inner single quotes so they cannot corrupt outer lexing.
 */
function maskPlpgsqlBody(body) {
  let out = '';
  let i = 0;
  let inSingleQuote = false;

  while (i < body.length) {
    const ch = body[i];
    const next = body[i + 1];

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
      while (i < body.length && body[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < body.length && !(body[i] === '*' && body[i + 1] === '/')) {
        out += body[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < body.length) {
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

/**
 * Masks SQL `--` line comments, `/* ... *\/` block comments, and plain PostgreSQL
 * `$tag$...$tag$` data string literals with spaces while preserving newline
 * positions for exact line numbers.
 *
 * For PL/pgSQL executable blocks (`DO $tag$ ... $tag$` and `AS $tag$ ... $tag$`),
 * the inner body is scanned (with its own comments masked and quote state isolated)
 * so destructive DDL hidden inside `DO $$ ... END $$;` cannot bypass lint.
 */
export function maskSqlComments(content) {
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

    // PostgreSQL dollar-quoted string or PL/pgSQL block: $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tagMatch = DOLLAR_TAG_RE.exec(content.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const bodyStart = i + tag.length;
        const closeIdx = content.indexOf(tag, bodyStart);
        const isCodeBlock = CODE_BLOCK_PREFIX_RE.test(out);

        out += tag;
        if (closeIdx === -1) {
          const rest = content.slice(bodyStart);
          out += isCodeBlock
            ? maskPlpgsqlBody(rest)
            : rest.replace(/[^\n]/g, ' ');
          break;
        }

        const body = content.slice(bodyStart, closeIdx);
        out += isCodeBlock
          ? maskPlpgsqlBody(body)
          : body.replace(/[^\n]/g, ' ');
        out += tag;
        i = closeIdx + tag.length;
        continue;
      }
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
 * Finds `ADD CONSTRAINT <name> CHECK (...)` clauses that omit `NOT VALID`.
 * Handles nested parentheses and single-quoted string literals inside CHECK (...).
 */
function findUnvalidatedCheckConstraints(masked) {
  const hits = [];
  ADD_CHECK_CONSTRAINT_RE.lastIndex = 0;
  let m;
  while ((m = ADD_CHECK_CONSTRAINT_RE.exec(masked)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    let inSingleQuote = false;

    while (i < masked.length && depth > 0) {
      const ch = masked[i];
      if (inSingleQuote) {
        if (ch === "'" && masked[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (ch === "'") inSingleQuote = false;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = true;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      i += 1;
    }

    const tail = masked.slice(i);
    if (!/^\s*NOT\s+VALID\b/i.test(tail)) {
      hits.push({ index: m.index });
    }
  }
  return hits;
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

function isExpandedRulesActive(baseName, expandedRulesMinPrefix) {
  const m = /^(\d{4})_/.exec(baseName);
  if (!m) return true;
  return Number(m[1]) >= expandedRulesMinPrefix;
}

/**
 * Lints a single SQL migration file for filename hygiene, destructive statements,
 * lock-risk DDL, and idempotent DDL.
 */
export function lintMigrationFile(
  filePath,
  content,
  { expandedRulesMinPrefix = EXPANDED_RULES_MIN_PREFIX } = {},
) {
  const relPath = toPosix(filePath);
  const baseName = path.basename(relPath);
  const findings = [];

  // Rule 2 (per-file): Filename hygiene
  if (!MIGRATION_FILENAME_RE.test(baseName)) {
    findings.push({
      rule: 'migrate-filename',
      file: relPath,
      line: 1,
      message: `Migration filename "${baseName}" does not match "^\\d{4}_[a-z0-9_]+\\.sql$". Fix: rename to a 4-digit zero-padded snake_case filename (e.g., "0041_feature_name.sql").`,
    });
  }

  const rawLines = content.split(/\r?\n/);
  const masked = maskSqlComments(content);

  // Rule 1: No bare destructive statements (all migrations)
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

  // Rule 1b: Expanded destructive & lock-risk DDL (enforced strictly on migrations >= 0041;
  // historical migrations <= 0040 are grandfathered).
  if (isExpandedRulesActive(baseName, expandedRulesMinPrefix)) {
    for (const { rule, kind, re, fix } of EXPANDED_DESTRUCTIVE_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(masked)) !== null) {
        if (hasAllowAnnotation(rawLines, masked, m.index, ALLOW_DESTRUCTIVE_RE)) {
          continue;
        }
        findings.push({
          rule,
          file: relPath,
          line: lineNumberAt(masked, m.index),
          statement: kind,
          message: `Unsafe DDL statement "${kind}" is forbidden in new migrations (>= 0041). Fix: ${fix}`,
        });
      }
    }

    for (const hit of findUnvalidatedCheckConstraints(masked)) {
      if (hasAllowAnnotation(rawLines, masked, hit.index, ALLOW_DESTRUCTIVE_RE)) {
        continue;
      }
      findings.push({
        rule: 'migrate-lock-risk',
        file: relPath,
        line: lineNumberAt(masked, hit.index),
        statement: 'ADD CONSTRAINT ... CHECK (without NOT VALID)',
        message:
          'Lock-risk DDL "ADD CONSTRAINT ... CHECK" without "NOT VALID" acquires an ACCESS EXCLUSIVE table scan in PG17. Fix: append "NOT VALID" (and follow up with "ALTER TABLE ... VALIDATE CONSTRAINT ..."), or annotate with "-- migrate-lint:allow-destructive reason: <why>".',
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
export function lintMigrationsDir(
  migrationsDir,
  { rootDir = process.cwd(), expandedRulesMinPrefix = EXPANDED_RULES_MIN_PREFIX } = {},
) {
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
    const displayPath = relPath.startsWith('..')
      ? toPosix(path.join(path.basename(migrationsDir), name))
      : relPath;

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
    findings.push(...lintMigrationFile(displayPath, content, { expandedRulesMinPrefix }));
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
