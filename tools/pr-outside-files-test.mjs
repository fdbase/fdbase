import test from 'node:test';
import assert from 'node:assert/strict';

import { findBlockedOutsideFiles, findBodySecrets, validatePullRequest } from './pr-outside-files.mjs';

test('findBlockedOutsideFiles allows trusted maintainers and blocks external sensitive paths', () => {
  const sensitive = ['.github/workflows/ci.yml', 'server/Cargo.toml', 'AGENTS.md', 'tools/repo-lint.mjs'];
  assert.deepEqual(
    findBlockedOutsideFiles(sensitive, { authorAssociation: 'OWNER', authorType: 'User' }),
    [],
  );

  const blocked = findBlockedOutsideFiles(
    ['apps/web/src/App.tsx', '.github/workflows/ci.yml', 'server/Cargo.toml', 'AGENTS.md'],
    { authorAssociation: 'FIRST_TIME_CONTRIBUTOR', authorType: 'User' },
  );
  assert.deepEqual(blocked, ['.github/workflows/ci.yml', 'server/Cargo.toml', 'AGENTS.md']);
});

test('dependabot may update lockfiles/manifests but never agent instructions', () => {
  const ok = findBlockedOutsideFiles(['server/Cargo.toml', 'server/Cargo.lock', 'apps/web/pnpm-lock.yaml'], {
    authorAssociation: 'NONE',
    authorType: 'Bot',
    authorLogin: 'dependabot[bot]',
  });
  assert.deepEqual(ok, []);

  const blocked = findBlockedOutsideFiles(['server/Cargo.lock', '.claude/settings.json', 'AGENTS.md'], {
    authorAssociation: 'NONE',
    authorType: 'Bot',
    authorLogin: 'dependabot[bot]',
  });
  assert.deepEqual(blocked, ['.claude/settings.json', 'AGENTS.md']);
});

test('validatePullRequest checks Conventional Commit title and redacts secrets in body', () => {
  const badTitle = validatePullRequest({
    title: 'update stuff',
    body: 'normal summary',
    files: ['apps/web/src/App.tsx'],
    authorAssociation: 'OWNER',
  });
  assert.equal(badTitle.ok, false);
  assert.match(badTitle.errors[0], /pr-title/);

  const fakeKey = `${'BEGIN RSA '}PRIVATE KEY-----`;
  assert.deepEqual(findBodySecrets(`-----${fakeKey}`), ['Private key block']);

  const good = validatePullRequest({
    title: 'fix(chat): cancel stalled SSE stream on disconnect',
    body: 'Verified with make smart-fast',
    files: ['server/crates/fdbase-mod-chat/src/stream.rs'],
    authorAssociation: 'FIRST_TIME_CONTRIBUTOR',
  });
  assert.equal(good.ok, true);
});
