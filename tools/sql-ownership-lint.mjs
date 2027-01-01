#!/usr/bin/env node
/**
 * Static SQL table ownership lint for fdbase.
 * Enforces L3 module data isolation across Rust module sources and SQL migrations.
 * Zero external dependencies — pure Node 20+ ESM.
 *
 * Usage:
 *   node tools/sql-ownership-lint.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODULE_TABLE_OWNERSHIP = Object.freeze({
  // `bot_team_tasks` is a shared work-capsule table co-used by fdbase-mod-bots and fdbase-mod-chat.
  'fdbase-mod-bots': Object.freeze([
    'bots',
    'bot_plugin_bindings',
    'bot_threads',
    'bot_thread_messages',
    'bot_triggers',
    'bot_trigger_runs',
  ]),
  'fdbase-mod-chat': Object.freeze(['conversations', 'messages']),
  'fdbase-mod-kb': Object.freeze(['kb_folders', 'kb_documents']),
  // Core memory-hub tables (`memory_entries`, `memory_provider_bindings`, `memory_tombstones`) belong to fdbase-core.
  'fdbase-mod-memory-dreamer': Object.freeze([
    'memory_dream_*',
    'user_memory_preferences',
    'memory_telemetry_events',
  ]),
  'fdbase-mod-tables': Object.freeze(['data_tables', 'table_fields', 'table_records']),
  'fdbase-mod-calendar': Object.freeze(['calendar_*']),
  'fdbase-mod-meetings': Object.freeze(['meeting_*']),
  'fdbase-mod-workflows': Object.freeze(['workflow_*']),
});

export const CORE_ONLY_MIGRATIONS = Object.freeze(['0001', '0002', '0003', '0004', '0005']);

const CORE_MIGRATION_SET = new Set(CORE_ONLY_MIGRATIONS);

// Matches SQL table references after FROM, JOIN, INTO, UPDATE, DELETE FROM, REFERENCES,
// TRUNCATE [TABLE], ALTER TABLE [IF EXISTS] [ONLY], or DROP TABLE [IF EXISTS].
const SQL_TABLE_REF_RE =
  /\b(?:DELETE\s+FROM|FROM|JOIN|INTO|UPDATE|REFERENCES|TRUNCATE(?:\s+TABLE)?|ALTER\s+TABLE(?:\s+IF\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+(?:ONLY\s+)?(?:"?[a-zA-Z_][a-zA-Z0-9_]*"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;

// Detects a SQL table-introducing keyword at the end of a line so multiline SQL is also caught.
const SQL_TRAILING_KEYWORD_RE =
  /\b(?:DELETE\s+FROM|FROM|JOIN|INTO|UPDATE|REFERENCES|TRUNCATE(?:\s+TABLE)?|ALTER\s+TABLE(?:\s+IF\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)(?:\s+ONLY)?\s*$/i;

const SQL_LEADING_IDENT_RE =
  /^\s*(?:"?[a-zA-Z_][a-zA-Z0-9_]*"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/;

const CREATE_TABLE_RE =
  /\bCREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?[a-zA-Z_][a-zA-Z0-9_]*"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;

const ALTER_TABLE_RE =
  /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?[a-zA-Z_][a-zA-Z0-9_]*"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;

const REFERENCES_RE =
  /\bREFERENCES\s+(?:"?[a-zA-Z_][a-zA-Z0-9_]*"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * Resolves the owning `fdbase-mod-*` crate for a given SQL table name,
 * or returns `null` if the table is a kernel/platform/unowned table.
 */
export function findOwningModule(tableName) {
  if (!tableName) return null;
  const normalized = tableName
    .replace(/^.*\./, '')
    .replace(/^"|"$/g, '')
    .toLowerCase();

  for (const [modName, patterns] of Object.entries(MODULE_TABLE_OWNERSHIP)) {
    for (const pattern of patterns) {
      if (pattern.endsWith('*')) {
        const prefix = pattern.slice(0, -1).toLowerCase();
        if (normalized.startsWith(prefix) && normalized.length > prefix.length) {
          return modName;
        }
      } else if (normalized === pattern.toLowerCase()) {
        return modName;
      }
    }
  }
  return null;
}

/**
 * Marks 0-indexed lines that lie inside any `#[cfg(test)]` block.
 */
function computeRustCfgTestLines(lines) {
  const inTest = new Array(lines.length).fill(false);
  let pendingCfgTest = false;
  let active = false;
  let braceDepth = 0;
  let sawOpenBrace = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!active && /^#\[cfg\(test\)\]/.test(trimmed)) {
      pendingCfgTest = true;
      inTest[i] = true;
      continue;
    }
    if (pendingCfgTest) {
      inTest[i] = true;
      if (trimmed.startsWith('#[') || trimmed === '' || trimmed.startsWith('//')) {
        continue;
      }
      active = true;
      pendingCfgTest = false;
      braceDepth = 0;
      sawOpenBrace = false;
    }
    if (active) {
      inTest[i] = true;
      for (const ch of lines[i]) {
        if (ch === '{') {
          braceDepth += 1;
          sawOpenBrace = true;
        } else if (ch === '}') {
          braceDepth -= 1;
        }
      }
      if ((sawOpenBrace && braceDepth <= 0) || (!sawOpenBrace && trimmed.endsWith(';'))) {
        active = false;
      }
    }
  }
  return inTest;
}

/**
 * Strips `//` line comments outside double-quoted Rust string literals.
 */
function stripRustLineComment(line) {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Masks SQL `--` line comments and `/* ... *\/` block comments with spaces
 * while preserving newline positions for exact line reporting.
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
 * Rule 1: Detects direct SQL queries against tables owned by a different `fdbase-mod-*` crate.
 */
export function lintRustSourceSql(filePath, content, moduleName) {
  const relPath = toPosix(filePath);
  const inferredModule =
    moduleName ?? (/^(?:server\/)?crates\/(fdbase-mod-[^/]+)\//.exec(relPath)?.[1] ?? null);
  if (!inferredModule) return [];

  const lines = content.split(/\r?\n/);
  const inTest = computeRustCfgTestLines(lines);
  const findings = [];
  let pendingTableKeyword = false;

  for (let i = 0; i < lines.length; i++) {
    if (inTest[i]) {
      pendingTableKeyword = false;
      continue;
    }

    const stripped = stripRustLineComment(lines[i]);
    if (!stripped.trim()) continue;

    const seenOnLine = new Set();

    if (pendingTableKeyword) {
      pendingTableKeyword = false;
      const lead = SQL_LEADING_IDENT_RE.exec(stripped);
      if (lead) {
        const table = lead[1];
        const owner = findOwningModule(table);
        if (owner && owner !== inferredModule) {
          seenOnLine.add(table.toLowerCase());
          findings.push({
            rule: 'sql-ownership-cross-module',
            file: relPath,
            line: i + 1,
            table,
            owner,
            module: inferredModule,
            message: `Module "${inferredModule}" directly queries table "${table}" owned by "${owner}". Fix: call the owning module via an L2 trait/bridge or service boundary instead of querying another module's tables directly.`,
          });
        }
      }
    }

    SQL_TABLE_REF_RE.lastIndex = 0;
    let m;
    while ((m = SQL_TABLE_REF_RE.exec(stripped)) !== null) {
      const table = m[1];
      const owner = findOwningModule(table);
      if (owner && owner !== inferredModule && !seenOnLine.has(table.toLowerCase())) {
        seenOnLine.add(table.toLowerCase());
        findings.push({
          rule: 'sql-ownership-cross-module',
          file: relPath,
          line: i + 1,
          table,
          owner,
          module: inferredModule,
          message: `Module "${inferredModule}" directly queries table "${table}" owned by "${owner}". Fix: call the owning module via an L2 trait/bridge or service boundary instead of querying another module's tables directly.`,
        });
      }
    }

    if (SQL_TRAILING_KEYWORD_RE.test(stripped)) {
      pendingTableKeyword = true;
    }
  }

  return findings;
}

/**
 * Rules 2 & 3: Enforces zero cross-module FKs in migrations and core migration purity (0001..0005).
 */
export function lintMigrationSqlOwnership(filePath, content) {
  const relPath = toPosix(filePath);
  const baseName = path.basename(relPath);
  const prefixMatch = /^(\d{4})_/.exec(baseName);
  const prefix = prefixMatch ? prefixMatch[1] : null;
  const isCoreMigration = prefix !== null && CORE_MIGRATION_SET.has(prefix);

  const masked = maskSqlComments(content);
  const findings = [];

  /** @type {Array<{ index: number, table: string, owner: string | null }>} */
  const tableContexts = [];

  CREATE_TABLE_RE.lastIndex = 0;
  let m;
  while ((m = CREATE_TABLE_RE.exec(masked)) !== null) {
    const table = m[1];
    const owner = findOwningModule(table);
    tableContexts.push({ index: m.index, table, owner });

    // Rule 3: Core migrations (0001..0005) must contain zero business-module tables
    // (chat core tables in 0004_chat_core.sql are part of the core schema).
    if (isCoreMigration && owner && owner !== 'fdbase-mod-chat') {
      findings.push({
        rule: 'sql-ownership-core-purity',
        file: relPath,
        line: lineNumberAt(masked, m.index),
        table,
        owner,
        message: `Core migration "${baseName}" defines business-module table "${table}" (owned by "${owner}"). Fix: move "${table}" into a dedicated module migration (0006+) so core migrations 0001..0005 stay free of business-module tables.`,
      });
    }
  }

  ALTER_TABLE_RE.lastIndex = 0;
  while ((m = ALTER_TABLE_RE.exec(masked)) !== null) {
    const table = m[1];
    const owner = findOwningModule(table);
    tableContexts.push({ index: m.index, table, owner });
  }

  tableContexts.sort((a, b) => a.index - b.index);

  const definedOwners = new Set(tableContexts.map((c) => c.owner).filter(Boolean));
  const slugToken = /^\d{4}_([a-z0-9]+)(?:_|\.sql$)/i.exec(baseName)?.[1]?.toLowerCase() ?? null;
  const filenameOwner =
    slugToken && Object.prototype.hasOwnProperty.call(MODULE_TABLE_OWNERSHIP, `fdbase-mod-${slugToken}`)
      ? `fdbase-mod-${slugToken}`
      : null;
  const fallbackOwner = definedOwners.size === 1 ? [...definedOwners][0] : filenameOwner;

  // Rule 2: Zero cross-module foreign keys in migrations/*.sql
  REFERENCES_RE.lastIndex = 0;
  while ((m = REFERENCES_RE.exec(masked)) !== null) {
    const refTable = m[1];
    const refOwner = findOwningModule(refTable);
    if (!refOwner) continue; // Kernel tables (orgs, spaces, users, secrets, etc.) are allowed

    // Find the nearest preceding CREATE TABLE / ALTER TABLE context.
    // If an enclosing table is unowned (`owner === null`), only fall back to
    // `filenameOwner` (for module-scoped migrations like `0012_tables_*.sql`),
    // never to a different table owned by another module later in the same file.
    let activeOwner = fallbackOwner;
    for (let j = tableContexts.length - 1; j >= 0; j--) {
      if (tableContexts[j].index <= m.index) {
        activeOwner = tableContexts[j].owner ?? filenameOwner;
        break;
      }
    }

    if (activeOwner && refOwner !== activeOwner) {
      findings.push({
        rule: 'sql-ownership-cross-module-fk',
        file: relPath,
        line: lineNumberAt(masked, m.index),
        table: refTable,
        owner: refOwner,
        module: activeOwner,
        message: `Migration "${baseName}" (module "${activeOwner}") defines a cross-module foreign key REFERENCES "${refTable}" (owned by "${refOwner}"). Fix: remove the cross-module FOREIGN KEY and reference by logical ID or kernel table instead.`,
      });
    }
  }

  return findings;
}

function walkRustFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRustFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Runs all SQL ownership checks across `server/crates/fdbase-mod-*\/src/**\/*.rs` and `server/migrations/*.sql`.
 */
export function lintSqlOwnership({ rootDir = process.cwd() } = {}) {
  const findings = [];
  const cratesDir = path.join(rootDir, 'server', 'crates');

  if (fs.existsSync(cratesDir)) {
    const modDirs = fs
      .readdirSync(cratesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('fdbase-mod-'))
      .map((d) => d.name)
      .sort();

    for (const modName of modDirs) {
      if (!Object.prototype.hasOwnProperty.call(MODULE_TABLE_OWNERSHIP, modName)) {
        findings.push({
          rule: 'sql-ownership-unregistered-module',
          file: toPosix(path.join('server', 'crates', modName, 'Cargo.toml')),
          line: 1,
          module: modName,
          message: `Module directory "server/crates/${modName}" is not registered in MODULE_TABLE_OWNERSHIP in tools/sql-ownership-lint.mjs. Fix: register its owned table patterns (or [] if stateless) in MODULE_TABLE_OWNERSHIP so L3 SQL data isolation cannot be bypassed.`,
        });
      }
      const srcDir = path.join(cratesDir, modName, 'src');
      const rsFiles = walkRustFiles(srcDir).sort();
      for (const fullPath of rsFiles) {
        const relPath = toPosix(path.relative(rootDir, fullPath));
        const content = fs.readFileSync(fullPath, 'utf8');
        findings.push(...lintRustSourceSql(relPath, content, modName));
      }
    }
  }

  const migrationsDir = path.join(rootDir, 'server', 'migrations');
  if (fs.existsSync(migrationsDir)) {
    const sqlFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const fileName of sqlFiles) {
      const fullPath = path.join(migrationsDir, fileName);
      const relPath = toPosix(path.relative(rootDir, fullPath));
      const content = fs.readFileSync(fullPath, 'utf8');
      findings.push(...lintMigrationSqlOwnership(relPath, content));
    }
  }

  return findings;
}

function main() {
  const started = performance.now();
  const findings = lintSqlOwnership({ rootDir: process.cwd() });
  const elapsedMs = Math.round(performance.now() - started);

  if (findings.length === 0) {
    console.log(`sql-ownership-lint: ok (${elapsedMs}ms)`);
    return;
  }

  for (const f of findings) {
    console.error(`[${f.rule}] ${f.file}:${f.line} — ${f.message}`);
  }
  console.error(
    `\nsql-ownership-lint failed with ${findings.length} violation(s) (${elapsedMs}ms).`,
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
