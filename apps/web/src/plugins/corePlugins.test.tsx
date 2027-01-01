import { describe, expect, it } from 'vitest';
import {
  CORE_PLUGIN_CATALOG,
  CORE_PLUGIN_IDS,
  createDefaultEnabledCorePlugins,
  isRetainedCorePluginId,
} from './corePlugins';

describe('corePlugins canonical 7-plugin catalog', () => {
  it('contains the exact 7 retained Core Plugins in canonical order', () => {
    expect(CORE_PLUGIN_IDS).toEqual([
      'core.chat',
      'core.bots',
      'core.workspace',
      'core.tables',
      'core.meetings',
      'core.workflows',
      'core.calendar',
    ]);
    expect(CORE_PLUGIN_CATALOG).toHaveLength(7);
    expect(Object.keys(createDefaultEnabledCorePlugins())).toEqual([
      'core.chat',
      'core.bots',
      'core.workspace',
      'core.tables',
      'core.meetings',
      'core.workflows',
      'core.calendar',
    ]);
  });

  it('rejects all 8 deleted and 2 converged legacy Core Plugin IDs', () => {
    const excluded = [
      'core.collab',
      'core.refinery',
      'core.ontology',
      'core.projects',
      'core.gitkb',
      'core.connectors',
      'core.channels',
      'core.devstudio',
      'core.kb',
      'core.memory_dreamer',
    ];
    for (const id of excluded) {
      expect(isRetainedCorePluginId(id)).toBe(false);
    }
  });
});
