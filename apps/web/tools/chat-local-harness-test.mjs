import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILTIN_ZEROCLAW_ID,
  FLAGSHIP_IDS,
  formatHarnessDisplayName,
  isBuiltinZeroClawAgent,
  readLocalHarnessPrefs,
  resolveEnabledLocalHarnesses,
  saveLocalHarnessDefaultEngine,
} from '../src/views/chat-local-harness.ts';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

test('zeroclaw is registered in FLAGSHIP_IDS and maps to FDBase 内置 display name', () => {
  assert.equal(BUILTIN_ZEROCLAW_ID, 'zeroclaw');
  assert.equal(FLAGSHIP_IDS.has('zeroclaw'), true);
  assert.equal(
    formatHarnessDisplayName({ id: 'zeroclaw', name: 'ZeroClaw Built-in' }),
    'FDBase 内置',
  );
  assert.equal(
    isBuiltinZeroClawAgent({ id: 'zeroclaw', protocol: 'zeroclaw-builtin' }),
    true,
  );
  assert.equal(
    isBuiltinZeroClawAgent({ id: 'claude', protocol: 'native-l1' }),
    false,
  );
});

test('empty PATH (no external CLI) pins built-in zeroclaw at top and sets it as default', () => {
  const storage = createMemoryStorage();
  const prefs = readLocalHarnessPrefs(storage);

  const snapshotAgents = [
    { id: 'claude', name: 'Claude Code', installed: false, available: false, protocol: 'native-l1' },
    { id: 'codex', name: 'Codex', installed: false, available: false, protocol: 'native-l1' },
    { id: 'pi', name: 'Pi Agent', installed: false, available: false, protocol: 'native-l1' },
    { id: 'goose', name: 'Goose', installed: false, available: false, protocol: 'acp' },
    {
      id: 'zeroclaw',
      name: 'ZeroClaw',
      installed: true,
      available: true,
      builtin: true,
      protocol: 'zeroclaw-builtin',
    },
  ];

  const resolved = resolveEnabledLocalHarnesses(snapshotAgents, prefs);
  assert.equal(resolved.defaultEngineId, 'zeroclaw');
  assert.equal(resolved.agents.length, 1);
  assert.deepEqual(resolved.agents[0], {
    id: 'zeroclaw',
    label: 'FDBase 内置',
    isDefault: true,
    isFlagship: true,
  });
});

test('external CLI installed allows one-click switch with persisted preference and falls back cleanly when removed', () => {
  const storage = createMemoryStorage();

  const withExternal = [
    {
      id: 'zeroclaw',
      name: 'ZeroClaw',
      installed: true,
      available: true,
      builtin: true,
      protocol: 'zeroclaw-builtin',
    },
    { id: 'claude', name: 'Claude Code', installed: true, available: true, protocol: 'native-l1' },
    { id: 'codex', name: 'Codex', installed: true, available: true, protocol: 'native-l1' },
    { id: 'goose', name: 'Goose', installed: true, available: true, protocol: 'acp' },
  ];

  // Before user preference: external CLIs present, zeroclaw remains flagship alongside claude/codex
  const initial = resolveEnabledLocalHarnesses(withExternal, readLocalHarnessPrefs(storage));
  assert.equal(initial.defaultEngineId, null);
  assert.equal(initial.agents.length, 4);
  assert.equal(initial.agents.find((a) => a.id === 'zeroclaw')?.isFlagship, true);
  assert.equal(initial.agents[initial.agents.length - 1].id, 'goose');

  // Switch to claude and remember preference
  saveLocalHarnessDefaultEngine('claude', storage);
  const afterClaude = resolveEnabledLocalHarnesses(withExternal, readLocalHarnessPrefs(storage));
  assert.equal(afterClaude.defaultEngineId, 'claude');
  assert.equal(afterClaude.agents[0].id, 'claude');
  assert.equal(afterClaude.agents[0].isDefault, true);

  // Switch to codex and remember preference
  saveLocalHarnessDefaultEngine('codex', storage);
  const afterCodex = resolveEnabledLocalHarnesses(withExternal, readLocalHarnessPrefs(storage));
  assert.equal(afterCodex.defaultEngineId, 'codex');
  assert.equal(afterCodex.agents[0].id, 'codex');
  assert.equal(afterCodex.agents[0].isDefault, true);

  // If external CLIs are later uninstalled (empty PATH), automatically falls back to zeroclaw
  const emptyPathAgain = withExternal.map((agent) =>
    agent.id === 'zeroclaw' ? agent : { ...agent, installed: false, available: false },
  );
  const fallback = resolveEnabledLocalHarnesses(emptyPathAgain, readLocalHarnessPrefs(storage));
  assert.equal(fallback.defaultEngineId, 'zeroclaw');
  assert.equal(fallback.agents.length, 1);
  assert.equal(fallback.agents[0].id, 'zeroclaw');
  assert.equal(fallback.agents[0].isDefault, true);
});
