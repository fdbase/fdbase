import { describe, expect, it } from 'vitest';
import {
  useSettingsPlugins as barrelPlugins,
  useSettingsProviders as barrelProviders,
} from '../useSettings';
import { useSettingsPlugins } from './useSettingsPlugins';
import {
  decodeRoleSelection,
  encodeRoleSelection,
  extractRoleFormState,
} from './useSettingsProviderModels';
import { useSettingsProviders } from './useSettingsProviders';

describe('Wave 2 Slice 1b: useSettingsProviders & useSettingsPlugins extraction', () => {
  it('re-exports useSettingsProviders and useSettingsPlugins identically from useSettings barrel', () => {
    expect(barrelProviders).toBe(useSettingsProviders);
    expect(barrelPlugins).toBe(useSettingsPlugins);
  });

  it('encodes, decodes, and extracts model role routing selections accurately', () => {
    const providers = [
      {
        id: 'prov-1',
        org_id: 'org-1',
        name: 'OpenAI',
        kind: 'openai_compatible' as const,
        base_url: 'https://api.openai.com/v1',
        default_model: 'gpt-4o',
        models: ['gpt-4o', 'gpt-4o-mini'],
        has_api_key: true,
        is_default: true,
        enabled: true,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];

    expect(encodeRoleSelection('gpt-4o-mini', providers)).toBe(
      'prov-1::gpt-4o-mini',
    );
    expect(
      encodeRoleSelection(
        { provider_id: 'prov-1', model: 'gpt-4o' },
        providers,
      ),
    ).toBe('prov-1::gpt-4o');
    expect(decodeRoleSelection('prov-1::gpt-4o-mini')).toEqual({
      provider_id: 'prov-1',
      model: 'gpt-4o-mini',
    });
    expect(decodeRoleSelection('custom-model')).toEqual({
      model: 'custom-model',
    });
    expect(decodeRoleSelection('   ')).toBeNull();

    expect(
      extractRoleFormState(
        {
          default: { provider_id: 'prov-1', model: 'gpt-4o' },
          title: 'gpt-4o-mini',
        },
        providers,
      ),
    ).toEqual({
      default: 'prov-1::gpt-4o',
      title: 'prov-1::gpt-4o-mini',
      compact: '',
      subagent: '',
    });
  });
});
