import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lintMigrationFile, lintMigrationsDir } from './migrate-lint.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'fdbase-migrate-lint-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('lintMigrationFile blocks bare DROP COLUMN, DROP TABLE, TRUNCATE, and ALTER COLUMN ... TYPE', () => {
  const sql = `
-- DROP TABLE commented_out;
/* TRUNCATE block_commented; */
ALTER TABLE users DROP COLUMN legacy_bio;
DROP TABLE old_sessions;
TRUNCATE TABLE audit_scratch;
ALTER TABLE users ALTER COLUMN email TYPE VARCHAR(255);
ALTER TABLE users ALTER COLUMN role SET DATA TYPE TEXT;
`;
  const hits = lintMigrationFile('server/migrations/0012_bad.sql', sql);
  assert.equal(hits.length, 5);
  assert.deepEqual(
    hits.map((h) => h.statement),
    ['DROP COLUMN', 'DROP TABLE', 'TRUNCATE', 'ALTER COLUMN ... TYPE', 'ALTER COLUMN ... TYPE'],
  );
  for (const h of hits) {
    assert.equal(h.rule, 'migrate-no-destructive');
    assert.match(h.message, /Fix:/);
  }
});

test('lintMigrationFile allows destructive statements with explicit allow-destructive reason comment', () => {
  const annotatedSql = `
-- migrate-lint:allow-destructive reason: drop unused staging column after 2 releases
ALTER TABLE users DROP COLUMN legacy_bio;

DROP TABLE old_tmp; -- migrate-lint:allow-destructive reason: ephemeral scratch table

-- migrate-lint:allow-destructive reason: widen column after dual-write backfill
ALTER TABLE users
  ALTER COLUMN email TYPE TEXT;
`;
  assert.equal(lintMigrationFile('server/migrations/0012_annotated.sql', annotatedSql).length, 0);

  // Missing non-empty reason must still fail
  const emptyReasonSql = `
-- migrate-lint:allow-destructive reason:
DROP TABLE old_tmp;
`;
  const emptyHits = lintMigrationFile('server/migrations/0012_empty_reason.sql', emptyReasonSql);
  assert.equal(emptyHits.length, 1);
  assert.equal(emptyHits[0].rule, 'migrate-no-destructive');
});

test('lintMigrationFile rejects missing IF NOT EXISTS on CREATE TABLE and CREATE INDEX', () => {
  const sql = `
CREATE TABLE widgets (id UUID PRIMARY KEY);
CREATE INDEX idx_widgets_id ON widgets (id);
CREATE UNIQUE INDEX idx_widgets_uniq ON widgets (id);
`;
  const hits = lintMigrationFile('server/migrations/0012_non_idempotent.sql', sql);
  assert.equal(hits.length, 3);
  for (const h of hits) {
    assert.equal(h.rule, 'migrate-idempotent-ddl');
    assert.match(h.message, /IF NOT EXISTS/);
  }

  const okSql = `
CREATE TABLE IF NOT EXISTS widgets (id UUID PRIMARY KEY);
CREATE INDEX IF NOT EXISTS idx_widgets_id ON widgets (id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_widgets_uniq ON widgets (id);
-- migrate-lint:allow-non-idempotent reason: legacy compatibility
CREATE TABLE special_view_backing (id UUID PRIMARY KEY);
`;
  assert.equal(lintMigrationFile('server/migrations/0012_idempotent.sql', okSql).length, 0);
});

test('lintMigrationsDir detects invalid filenames and duplicate numeric prefixes', () => {
  const dir = makeTempDir();
  try {
    const validSql = 'CREATE TABLE IF NOT EXISTS sample_items (id UUID PRIMARY KEY);\n';
    fs.writeFileSync(path.join(dir, '0001_init.sql'), validSql, 'utf8');
    fs.writeFileSync(path.join(dir, '0001_duplicate.sql'), validSql, 'utf8');
    fs.writeFileSync(path.join(dir, 'bad-name.sql'), validSql, 'utf8');

    const hits = lintMigrationsDir(dir);
    const rules = hits.map((h) => h.rule);
    assert.ok(rules.includes('migrate-unique-prefix'), `expected duplicate prefix, got: ${rules}`);
    assert.ok(rules.includes('migrate-filename'), `expected filename error, got: ${rules}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lintMigrationsDir passes with zero violations on the real migrations directory', () => {
  const findings = lintMigrationsDir(path.join(REPO_ROOT, 'server', 'migrations'));
  assert.deepEqual(findings, []);
});
