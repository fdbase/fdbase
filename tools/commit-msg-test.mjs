import test from 'node:test';
import assert from 'node:assert/strict';

import { validateCommitMessage } from './commit-msg.mjs';

test('accepts valid conventional commits and swarm merge subjects', () => {
  const valid = [
    'feat(chat): stream SSE deltas with cancellation token',
    'fix(auth): reject expired session cookie on refresh',
    'refactor!: replace legacy vault cipher with AES-256-GCM',
    'docs(governance): add layered AGENTS.md and REVIEW.md',
    'chore: wire repo-lint into make fast quality gate',
    'swarm: merge p4b-web-tools-search',
    'Merge branch \'main\' into feat/governance',
    'Revert "feat(chat): add experimental flag"',
    '# Git comment line\n\nfix(kb): preserve CJK tokens in tsvector search',
  ];

  for (const msg of valid) {
    const res = validateCommitMessage(msg);
    assert.equal(res.ok, true, `expected valid: ${msg} -> ${res.error}`);
  }
});

test('rejects empty, malformed, too-short, and vague commit subjects', () => {
  const invalid = [
    '',
    '# only comments\n# nothing else',
    'updated some files',
    'unknown(scope): valid length description here',
    'fix: short',
    'fix: fix bug',
    'chore: update',
    'feat: wip',
    'chore(web): update files.',
    'fix(core): bug fix!',
  ];

  for (const msg of invalid) {
    const res = validateCommitMessage(msg);
    assert.equal(res.ok, false, `expected invalid: ${msg}`);
    assert.ok(res.error && res.error.includes('Fix:'));
  }
});
