import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '..');

const SQL_OWNERSHIP_CLI = path.join(TOOLS_DIR, 'sql-ownership-lint.mjs');
const MIGRATE_LINT_CLI = path.join(TOOLS_DIR, 'migrate-lint.mjs');
const FILE_SIZE_RATCHET_CLI = path.join(TOOLS_DIR, 'file-size-ratchet.mjs');
const REPO_LINT_CLI = path.join(TOOLS_DIR, 'repo-lint.mjs');

function makeTempRepo(prefix = 'fdbase-arch-verify-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, relPath, content) {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function runCli(scriptAbsPath, cwd, args = []) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [scriptAbsPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

test('CLI negative lock: sql-ownership-lint catches cross-module SQL in fdbase-mod-tables with exact lines', () => {
  const tempRoot = makeTempRepo();
  try {
    writeFile(
      tempRoot,
      'server/crates/fdbase-mod-tables/src/repo.rs',
      [
        'pub fn cross_module_queries() {',
        '    let _q1 = "SELECT * FROM kb_documents WHERE id = $1";',
        '    let _q2 = "SELECT id FROM',
        '    conversations WHERE space_id = $1";',
        '    let _q3 = "SELECT * FROM table_records JOIN messages m ON m.id = table_records.id";',
        '    let _q4 = "TRUNCATE kb_documents";',
        '    let _q5 = "ALTER TABLE IF EXISTS ONLY kb_folders ADD COLUMN x INT";',
        '    let _q6 = "DROP TABLE IF EXISTS kb_documents";',
        '}',
        '',
      ].join('\n'),
    );

    const res = runCli(SQL_OWNERSHIP_CLI, tempRoot);
    assert.equal(res.status, 1, `expected exit 1, stderr:\n${res.stderr}`);

    const expectedLines = [
      { line: 2, table: 'kb_documents' },
      { line: 4, table: 'conversations' },
      { line: 5, table: 'messages' },
      { line: 6, table: 'kb_documents' },
      { line: 7, table: 'kb_folders' },
      { line: 8, table: 'kb_documents' },
    ];
    for (const { line, table } of expectedLines) {
      assert.match(
        res.stderr,
        new RegExp(
          `\\[sql-ownership-cross-module\\] server/crates/fdbase-mod-tables/src/repo\\.rs:${line}\\b.*${table}.*Fix:`,
        ),
        `expected violation on line ${line} for ${table}, stderr:\n${res.stderr}`,
      );
    }
    assert.match(res.stderr, /failed with 6 violation\(s\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI negative lock: sql-ownership-lint catches cross-module FK and core migration purity violations', () => {
  const tempRoot = makeTempRepo();
  try {
    writeFile(
      tempRoot,
      'server/migrations/0012_tables_bad_fk.sql',
      'CREATE TABLE IF NOT EXISTS table_links (id UUID PRIMARY KEY, doc_id UUID REFERENCES kb_documents(id));\n',
    );
    writeFile(
      tempRoot,
      'server/migrations/0003_core_polluted.sql',
      'CREATE TABLE IF NOT EXISTS kb_documents (id UUID PRIMARY KEY);\n',
    );

    const res = runCli(SQL_OWNERSHIP_CLI, tempRoot);
    assert.equal(res.status, 1, `expected exit 1, stderr:\n${res.stderr}`);

    assert.match(
      res.stderr,
      /\[sql-ownership-cross-module-fk\] server\/migrations\/0012_tables_bad_fk\.sql:1\b.*kb_documents.*Fix:/,
    );
    assert.match(
      res.stderr,
      /\[sql-ownership-core-purity\] server\/migrations\/0003_core_polluted\.sql:1\b.*kb_documents.*Fix:/,
    );
    assert.match(res.stderr, /failed with 2 violation\(s\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI negative lock: migrate-lint catches destructive & non-idempotent DDL and honors allow-destructive', () => {
  const tempRoot = makeTempRepo();
  try {
    writeFile(
      tempRoot,
      'server/migrations/0012_bad_destructive.sql',
      [
        'ALTER TABLE data_tables DROP COLUMN obsolete_col;',
        'DROP TABLE kb_documents;',
        'TRUNCATE table_records;',
        'ALTER TABLE table_fields ALTER COLUMN name TYPE INT;',
        'CREATE TABLE bad_unscoped (id UUID PRIMARY KEY);',
        '',
      ].join('\n'),
    );

    const res = runCli(MIGRATE_LINT_CLI, tempRoot);
    assert.equal(res.status, 1, `expected exit 1, stderr:\n${res.stderr}`);

    assert.match(
      res.stderr,
      /\[migrate-no-destructive\] server\/migrations\/0012_bad_destructive\.sql:1\b.*DROP COLUMN.*Fix:/,
    );
    assert.match(
      res.stderr,
      /\[migrate-no-destructive\] server\/migrations\/0012_bad_destructive\.sql:2\b.*DROP TABLE.*Fix:/,
    );
    assert.match(
      res.stderr,
      /\[migrate-no-destructive\] server\/migrations\/0012_bad_destructive\.sql:3\b.*TRUNCATE.*Fix:/,
    );
    assert.match(
      res.stderr,
      /\[migrate-no-destructive\] server\/migrations\/0012_bad_destructive\.sql:4\b.*ALTER COLUMN \.\.\. TYPE.*Fix:/,
    );
    assert.match(
      res.stderr,
      /\[migrate-idempotent-ddl\] server\/migrations\/0012_bad_destructive\.sql:5\b.*CREATE TABLE.*Fix:/,
    );
    assert.match(res.stderr, /failed with 5 violation\(s\)/);

    // Annotating DROP COLUMN with allow-destructive must pass with exit code 0
    writeFile(
      tempRoot,
      'server/migrations/0012_bad_destructive.sql',
      [
        '-- migrate-lint:allow-destructive reason: expand-and-contract phase 2',
        'ALTER TABLE data_tables DROP COLUMN obsolete_col;',
        '',
      ].join('\n'),
    );

    const allowedRes = runCli(MIGRATE_LINT_CLI, tempRoot);
    assert.equal(allowedRes.status, 0, `expected exit 0, stderr:\n${allowedRes.stderr}`);
    assert.match(allowedRes.stdout, /migrate-lint: ok/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI negative lock: file-size-ratchet enforces zero exemption for T25 refactored services', () => {
  const tempRoot = makeTempRepo();
  try {
    const oversized = `${Array.from({ length: 905 }, (_, i) => `pub fn f_${i}() {}`).join('\n')}\n`;
    const targets = [
      'server/crates/fdbase-mod-chat/src/service.rs',
      'server/crates/fdbase-mod-tables/src/service.rs',
      'server/crates/fdbase-mod-kb/src/service.rs',
      'server/crates/fdbase-core/src/gateway/service.rs',
    ];
    for (const rel of targets) {
      writeFile(tempRoot, rel, oversized);
    }

    const res = runCli(FILE_SIZE_RATCHET_CLI, tempRoot);
    assert.equal(res.status, 1, `expected exit 1, stderr:\n${res.stderr}`);

    for (const rel of targets) {
      const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(
        res.stderr,
        new RegExp(`\\[file-size-ratchet\\] ${escaped}:901\\b.*905 prod lines.*Fix:`),
        `expected file-size-ratchet violation for ${rel}, stderr:\n${res.stderr}`,
      );
    }
    assert.match(res.stderr, /failed with 4 violation\(s\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI negative lock: repo-lint full-repo integration catches cross-module SQL and bare DROP COLUMN', () => {
  const tempRoot = makeTempRepo();
  try {
    writeFile(
      tempRoot,
      'server/crates/fdbase-mod-tables/src/repo.rs',
      'pub fn leak() {\n    let _ = "SELECT * FROM kb_documents WHERE id = $1";\n}\n',
    );
    writeFile(
      tempRoot,
      'server/migrations/0012_bad_drop.sql',
      'ALTER TABLE data_tables DROP COLUMN obsolete_col;\n',
    );

    const res = runCli(REPO_LINT_CLI, tempRoot);
    assert.equal(res.status, 1, `expected exit 1, stderr:\n${res.stderr}`);

    assert.match(
      res.stderr,
      /\[sql-ownership-cross-module\] server\/crates\/fdbase-mod-tables\/src\/repo\.rs:2\b.*kb_documents.*Fix:/,
    );
    assert.match(
      res.stderr,
      /\[migrate-no-destructive\] server\/migrations\/0012_bad_drop\.sql:1\b.*DROP COLUMN.*Fix:/,
    );
    assert.match(res.stderr, /failed with 2 violation\(s\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI positive smoke: all 4 architecture & repo lints exit 0 on the real repository', () => {
  for (const [name, cli] of [
    ['sql-ownership-lint', SQL_OWNERSHIP_CLI],
    ['migrate-lint', MIGRATE_LINT_CLI],
    ['file-size-ratchet', FILE_SIZE_RATCHET_CLI],
    ['repo-lint', REPO_LINT_CLI],
  ]) {
    const res = runCli(cli, REPO_ROOT);
    assert.equal(
      res.status,
      0,
      `${name} failed on real repo (status=${res.status})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
    assert.match(res.stdout, /ok/, `${name} produced no ok banner on stdout`);
  }
});
