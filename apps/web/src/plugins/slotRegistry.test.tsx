import { describe, expect, it } from 'vitest';
import { parseChatArtifacts } from './chatArtifactParser';
import {
  groupExtensionsByUiSlot,
  isCanonicalUiSlot,
  PLUGIN_CAPABILITY_LABELS,
  UI_SLOT_METADATA,
  UI_SLOT_ORDER,
} from './slotRegistry';
import type { PluginCapabilitySlot, UiSlot, UnifiedExtensionEntry } from './types';

const CANONICAL_SLOTS: readonly UiSlot[] = [
  'context_action',
  'file_renderer',
  'table_view',
  'chat_artifact',
  'inspector',
  'standalone_page',
  'home_widget',
  'workspace_node',
  'editor_embed',
];

describe('Web canonical UiSlot & PluginCapabilitySlot alignment (ADR-0013 P0-3)', () => {
  it('declares all 9 canonical snake_case UI slots in order with complete metadata', () => {
    expect(UI_SLOT_ORDER).toEqual(CANONICAL_SLOTS);
    expect(UI_SLOT_ORDER).toHaveLength(9);
    for (const slot of CANONICAL_SLOTS) {
      expect(isCanonicalUiSlot(slot)).toBe(true);
      expect(UI_SLOT_METADATA[slot].id).toBe(slot);
      expect(UI_SLOT_METADATA[slot].label.length).toBeGreaterThan(0);
    }
    expect(isCanonicalUiSlot('sidebar_panel')).toBe(false);
    expect(isCanonicalUiSlot('unknown_slot')).toBe(false);
  });

  it('includes connect_transport in PluginCapabilitySlot labels', () => {
    const caps: PluginCapabilitySlot[] = [
      'data',
      'tools',
      'agent',
      'memory',
      'ui',
      'connect_transport',
    ];
    for (const cap of caps) {
      expect(PLUGIN_CAPABILITY_LABELS[cap].length).toBeGreaterThan(0);
    }
  });

  it('groups extensions across all 9 canonical slots while respecting G3 RBAC filtering', () => {
    const entries: UnifiedExtensionEntry[] = [
      {
        id: 'fdbase.grill',
        name: 'Grill Inquiry',
        grade: 'G1',
        driver: 'sidecar',
        capabilities: ['agent', 'tools', 'ui'],
        ui_slots: ['chat_artifact', 'home_widget', 'workspace_node', 'editor_embed'],
        enabled: true,
      },
      {
        id: 'ext.relay',
        name: 'Relay Transport',
        grade: 'G3',
        driver: 'sidecar',
        capabilities: ['connect_transport'],
        ui_slots: ['standalone_page', 'inspector'],
        enabled: true,
      },
    ];

    const memberGrouped = groupExtensionsByUiSlot(entries, false);
    expect(Object.keys(memberGrouped)).toEqual(CANONICAL_SLOTS);
    expect(memberGrouped.home_widget.map((e) => e.id)).toEqual(['fdbase.grill']);
    expect(memberGrouped.workspace_node.map((e) => e.id)).toEqual(['fdbase.grill']);
    expect(memberGrouped.editor_embed.map((e) => e.id)).toEqual(['fdbase.grill']);
    expect(memberGrouped.standalone_page).toHaveLength(0);

    const adminGrouped = groupExtensionsByUiSlot(entries, true);
    expect(adminGrouped.standalone_page.map((e) => e.id)).toEqual(['ext.relay']);
    expect(adminGrouped.inspector.map((e) => e.id)).toEqual(['ext.relay']);
  });

  it('accepts all 9 canonical slots in chatArtifactParser and falls back for unknown slots', () => {
    for (const slot of CANONICAL_SLOTS) {
      const md = [
        '```fdbase-card',
        JSON.stringify({
          schema: 'fdbase.ui.card/v1',
          id: `card-${slot}`,
          pluginId: 'fdbase.grill',
          slot,
          title: `Card for ${slot}`,
        }),
        '```',
      ].join('\n');
      const segs = parseChatArtifacts(md);
      expect(segs).toHaveLength(1);
      expect(segs[0].type).toBe('card');
      if (segs[0].type === 'card') {
        expect(segs[0].spec.slot).toBe(slot);
      }
    }

    const fallbackMd = [
      '```fdbase-card',
      JSON.stringify({
        schema: 'fdbase.ui.card/v1',
        title: 'Unknown slot fallback',
        slot: 'legacy_nonexistent',
      }),
      '```',
    ].join('\n');
    const fallbackSegs = parseChatArtifacts(fallbackMd);
    expect(fallbackSegs).toHaveLength(1);
    if (fallbackSegs[0].type === 'card') {
      expect(fallbackSegs[0].spec.slot).toBe('chat_artifact');
    }
  });
});
