import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CORE_ONLY_MIGRATIONS,
  MODULE_TABLE_OWNERSHIP,
  lintMigrationSqlOwnership,
  lintRustSourceSql,
  lintSqlOwnership,
} from './sql-ownership-lint.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('MODULE_TABLE_OWNERSHIP and CORE_ONLY_MIGRATIONS expose expected contracts', () => {
  assert.deepEqual(MODULE_TABLE_OWNERSHIP['fdbase-mod-chat'], ['conversations', 'messages']);
  assert.deepEqual(MODULE_TABLE_OWNERSHIP['fdbase-mod-kb'], ['kb_folders', 'kb_documents']);
  assert.deepEqual(MODULE_TABLE_OWNERSHIP['fdbase-mod-tables'], [
    'data_tables',
    'table_fields',
    'table_records',
  ]);
  assert.deepEqual(MODULE_TABLE_OWNERSHIP['fdbase-mod-calendar'], ['calendar_*']);
  assert.deepEqual(MODULE_TABLE_OWNERSHIP['fdbase-mod-workflows'], ['workflow_*']);
  assert.deepEqual(CORE_ONLY_MIGRATIONS, ['0001', '0002', '0003', '0004', '0005']);
});

test('lintRustSourceSql detects cross-module SQL queries and reports exact file:line + Fix', () => {
  const src = [
    'pub async fn bad(pool: &PgPool) {',
    '    let _ = sqlx::query("SELECT id FROM kb_documents WHERE space_id = $1");',
    '    let _ = sqlx::query("SELECT * FROM conversations JOIN table_records ON true");',
    '    let _ = sqlx::query("INSERT INTO calendar_events (id) VALUES ($1)");',
    '    let _ = sqlx::query("UPDATE data_tables SET title = $1");',
    '    let _ = sqlx::query("DELETE FROM workflow_runs WHERE id = $1");',
    '}',
  ].join('\n');

  const hits = lintRustSourceSql('server/crates/fdbase-mod-chat/src/service.rs', src, 'fdbase-mod-chat');
  assert.equal(hits.length, 5);
  assert.equal(hits[0].line, 2);
  assert.equal(hits[0].table, 'kb_documents');
  assert.equal(hits[0].owner, 'fdbase-mod-kb');
  assert.match(hits[0].message, /Fix: call the owning module via an L2 trait\/bridge/);

  assert.equal(hits[1].line, 3);
  assert.equal(hits[1].table, 'table_records');
  assert.equal(hits[1].owner, 'fdbase-mod-tables');

  assert.equal(hits[2].line, 4);
  assert.equal(hits[2].table, 'calendar_events');
  assert.equal(hits[2].owner, 'fdbase-mod-calendar');

  assert.equal(hits[3].line, 5);
  assert.equal(hits[3].table, 'data_tables');

  assert.equal(hits[4].line, 6);
  assert.equal(hits[4].table, 'workflow_runs');
  assert.equal(hits[4].owner, 'fdbase-mod-workflows');
});

test('lintRustSourceSql allows own tables, kernel tables, line comments, and #[cfg(test)] blocks', () => {
  const src = [
    '// Note: never query FROM kb_documents here',
    'pub async fn ok(pool: &PgPool) {',
    '    let _ = sqlx::query("SELECT id FROM conversations JOIN spaces ON spaces.id = conversations.space_id");',
    '    let _ = sqlx::query("SELECT id FROM approvals WHERE org_id = $1");',
    '}',
    '',
    '#[cfg(test)]',
    'mod tests {',
    '    fn helper() {',
    '        let _ = "SELECT * FROM kb_documents";',
    '        let _ = "DELETE FROM data_tables";',
    '    }',
    '}',
  ].join('\n');

  const hits = lintRustSourceSql('server/crates/fdbase-mod-chat/src/service.rs', src, 'fdbase-mod-chat');
  assert.equal(hits.length, 0);
});

test('lintMigrationSqlOwnership detects cross-module foreign keys and allows kernel FKs', () => {
  const badMigration = `
CREATE TABLE IF NOT EXISTS kb_documents (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    linked_table_id UUID REFERENCES data_tables(id) ON DELETE SET NULL
);
`;
  const hits = lintMigrationSqlOwnership('server/migrations/0012_kb_links.sql', badMigration);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, 'sql-ownership-cross-module-fk');
  assert.equal(hits[0].table, 'data_tables');
  assert.equal(hits[0].owner, 'fdbase-mod-tables');
  assert.equal(hits[0].line, 6);
  assert.match(hits[0].message, /Fix:/);

  const okMigration = `
CREATE TABLE IF NOT EXISTS kb_documents (
    id UUID PRIMARY KEY,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    folder_id UUID REFERENCES kb_folders(id) ON DELETE SET NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL
);
`;
  assert.equal(lintMigrationSqlOwnership('server/migrations/0006_kb.sql', okMigration).length, 0);
});

test('lintMigrationSqlOwnership detects business-module tables in core migrations 0001..0005', () => {
  const impureCore = `
CREATE TABLE IF NOT EXISTS orgs (id UUID PRIMARY KEY);
CREATE TABLE IF NOT EXISTS kb_documents (id UUID PRIMARY KEY);
CREATE TABLE IF NOT EXISTS ontology_entities (id UUID PRIMARY KEY);
`;
  const hits = lintMigrationSqlOwnership('server/migrations/0002_spaces_and_vault.sql', impureCore);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].rule, 'sql-ownership-core-purity');
  assert.equal(hits[0].table, 'kb_documents');
  assert.equal(hits[0].line, 3);
  assert.match(hits[0].message, /Fix:/);

  assert.equal(hits[1].rule, 'sql-ownership-core-purity');
  assert.equal(hits[1].table, 'ontology_entities');
  assert.equal(hits[1].line, 4);
});

test('lintSqlOwnership passes with zero violations on the real repository', () => {
  const findings = lintSqlOwnership({ rootDir: REPO_ROOT });
  assert.deepEqual(findings, []);
});
