import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXPANDED_RULES_MIN_PREFIX,
  lintMigrationFile,
  lintMigrationsDir,
  maskSqlComments,
} from './migrate-lint.mjs';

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

test('lintMigrationFile blocks RENAME, SET NOT NULL, DROP CONSTRAINT, non-concurrent DROP INDEX, and unvalidated CHECK on >= 0041', () => {
  assert.equal(EXPANDED_RULES_MIN_PREFIX, 41);
  const unsafeSql = `
ALTER TABLE users RENAME COLUMN bio TO biography;
ALTER TABLE users RENAME TO accounts;
ALTER TABLE users ALTER COLUMN email SET NOT NULL;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
DROP INDEX IF EXISTS idx_users_old;
ALTER TABLE users
  ADD CONSTRAINT users_status_check
  CHECK (status IN ('active', 'disabled') AND length(status) > 0);
`;
  const hits = lintMigrationFile('server/migrations/0041_unsafe_ops.sql', unsafeSql);
  assert.deepEqual(
    hits.map((h) => h.statement),
    [
      'RENAME',
      'RENAME',
      'DROP CONSTRAINT',
      'SET NOT NULL',
      'DROP INDEX (without CONCURRENTLY)',
      'ADD CONSTRAINT ... CHECK (without NOT VALID)',
    ],
  );

  // Safe alternatives pass cleanly on >= 0041
  const safeSql = `
DROP INDEX CONCURRENTLY IF EXISTS idx_users_old;
ALTER TABLE users
  ADD CONSTRAINT users_status_check
  CHECK (status IN ('active', 'disabled') AND status != ')') NOT VALID;
-- migrate-lint:allow-destructive reason: expand-and-contract cleanup
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_old_check;
`;
  assert.equal(lintMigrationFile('server/migrations/0041_safe_ops.sql', safeSql).length, 0);

  // Historical migrations <= 0040 are grandfathered for the new rules
  assert.equal(lintMigrationFile('server/migrations/0040_historical.sql', unsafeSql).length, 0);
});

test('lintMigrationFile handles PostgreSQL $$ / $tag$ dollar-quoted blocks without bypass or false positives', () => {
  // Destructive DDL inside DO $$ ... $$ or DO $mig$ ... $mig$ MUST be caught
  const doBlockSql = `
DO $$
BEGIN
    DROP TABLE old_sessions;
END $$;

DO $mig$
BEGIN
    -- RENAME COLUMN ignored_in_comment TO x;
    ALTER TABLE users RENAME COLUMN a TO b;
END $mig$;
`;
  const doHits = lintMigrationFile('server/migrations/0041_do_block.sql', doBlockSql);
  assert.deepEqual(
    doHits.map((h) => h.statement),
    ['DROP TABLE', 'RENAME'],
  );

  // Plain dollar-quoted string literals with apostrophes & DDL keywords must not false-positive
  // or corrupt outer lexing for subsequent real DDL statements.
  const dataLiteralSql = `
INSERT INTO docs (body) VALUES ($$don't DROP TABLE users; RENAME COLUMN a TO b;$$);
DROP TABLE real_drop;
`;
  const litHits = lintMigrationFile('server/migrations/0041_dollar_literal.sql', dataLiteralSql);
  assert.equal(litHits.length, 1);
  assert.equal(litHits[0].statement, 'DROP TABLE');
  assert.equal(litHits[0].line, 3);
  assert.equal(maskSqlComments(dataLiteralSql).split('\n').length, dataLiteralSql.split('\n').length);
});

test('lintMigrationsDir passes with zero violations on the real migrations directory', () => {
  const findings = lintMigrationsDir(path.join(REPO_ROOT, 'server', 'migrations'));
  assert.deepEqual(findings, []);
});
