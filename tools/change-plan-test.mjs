import test from 'node:test';
import assert from 'node:assert/strict';

import { planChange } from './change-plan.mjs';

test('planChange classifies docs-only changes', () => {
  const p = planChange(['docs/README.md', 'README.md'], { effectiveLines: 0 });
  assert.equal(p.tier, 'docs');
  assert.equal(p.worktreeRecommended, false);
  assert.deepEqual(p.recommendedCommands, ['make lint-repo']);
});

test('planChange classifies tiny code changes', () => {
  const p = planChange(['apps/web/src/App.tsx'], { effectiveLines: 18 });
  assert.equal(p.tier, 'tiny');
  assert.equal(p.worktreeRecommended, false);
  assert.deepEqual(p.recommendedCommands, ['make smart-fast']);
});

test('planChange classifies standard and full changes with docs reminders', () => {
  const std = planChange(['apps/web/src/a.tsx', 'apps/web/src/b.tsx', 'apps/web/src/c.tsx'], {
    effectiveLines: 120,
  });
  assert.equal(std.tier, 'standard');
  assert.equal(std.worktreeRecommended, true);

  const full = planChange(
    ['server/migrations/0042_test.sql', 'server/crates/fdbase-server/src/routes/chat.rs'],
    { effectiveLines: 1600, largestFiles: ['server/crates/fdbase-server/src/routes/chat.rs (1500)'] },
  );
  assert.equal(full.tier, 'full');
  assert.equal(full.size.over, true);
  assert.ok(full.docsCheck.some((d) => d.includes('docs/openapi.json')));
  assert.match(full.landingHint, /split/i);
});
