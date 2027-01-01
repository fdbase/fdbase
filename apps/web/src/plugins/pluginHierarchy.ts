/* ==========================================================================
   ADR-0008 Two-Layer Parent-Child Plugin Hierarchy & Legacy Alias Resolution
   Depth <= 2 enforced; graceful fallback when older backends omit parent_id,
   self_enabled, or effective_enabled.
   ========================================================================== */

import type { PluginSummary } from '../api/types';
import { compareCorePluginOrder, CORE_PLUGIN_ID_SET } from './corePlugins';

export type PluginToggleScope = 'org' | 'space';

export const CORE_AGENT_PARENT_IDS: readonly string[] = [
  'core.agent',
  'core.chat',
];

const BIDIRECTIONAL_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ['core.agent', 'core.chat'],
  ['core.agent.bots', 'core.bots'],
  ['core.agent.workflows', 'core.workflows'],
];

const DEFAULT_PARENT_BY_PLUGIN_ID: Readonly<Record<string, string>> = {
  'core.bots': 'core.chat',
  'core.agent.bots': 'core.chat',
  'core.workflows': 'core.chat',
  'core.agent.workflows': 'core.chat',
  'core.agent.harness': 'core.chat',
  'core.tables': 'core.workspace',
  'core.meetings': 'core.workspace',
  'core.calendar': 'core.workspace',
};

const KNOWN_ADR0008_PLUGIN_IDS = new Set<string>([
  ...CORE_PLUGIN_ID_SET,
  'core.agent',
  'core.agent.bots',
  'core.agent.workflows',
  'core.agent.harness',
]);

const PARENT_SORT_ORDER: Readonly<Record<string, number>> = {
  'core.agent': 0,
  'core.chat': 0,
  'core.workspace': 1,
};

const CHILD_SORT_ORDER: Readonly<Record<string, number>> = {
  'core.bots': 0,
  'core.agent.bots': 0,
  'core.workflows': 1,
  'core.agent.workflows': 1,
  'core.agent.harness': 2,
  'core.tables': 0,
  'core.meetings': 1,
  'core.calendar': 2,
};

export function isKnownCorePluginId(pluginId: string): boolean {
  return KNOWN_ADR0008_PLUGIN_IDS.has(pluginId);
}

export function getPluginIdAliases(pluginId: string): readonly string[] {
  for (const group of BIDIRECTIONAL_ALIAS_GROUPS) {
    if (group.includes(pluginId)) return group;
  }
  return [pluginId];
}

export function pluginIdsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return getPluginIdAliases(a).includes(b);
}

export function findPluginByIdOrAlias(
  plugins: readonly PluginSummary[],
  pluginId: string,
): PluginSummary | undefined {
  const aliases = getPluginIdAliases(pluginId);
  return plugins.find((item) => aliases.includes(item.id));
}

export function resolvePluginParentId(plugin: PluginSummary): string | null {
  if (plugin.parent_id !== undefined) {
    return plugin.parent_id && plugin.parent_id.trim() ? plugin.parent_id : null;
  }
  return DEFAULT_PARENT_BY_PLUGIN_ID[plugin.id] ?? null;
}

export function resolvePluginSelfEnabled(
  plugin: PluginSummary,
  scope: PluginToggleScope = 'space',
): boolean {
  if (scope === 'org') {
    return plugin.org_enabled;
  }
  if (typeof plugin.self_enabled === 'boolean') {
    return plugin.self_enabled;
  }
  if (plugin.space_override !== undefined && plugin.space_override !== null) {
    return plugin.org_enabled && plugin.space_override;
  }
  return plugin.org_enabled && plugin.enabled;
}

export function resolvePluginEffectiveEnabled(
  plugin: PluginSummary,
  allPlugins: readonly PluginSummary[],
  scope: PluginToggleScope = 'space',
): boolean {
  const selfEnabled = resolvePluginSelfEnabled(plugin, scope);
  const parentId = resolvePluginParentId(plugin);
  if (!parentId) {
    if (scope === 'space' && typeof plugin.effective_enabled === 'boolean') {
      return plugin.effective_enabled;
    }
    return selfEnabled;
  }
  const parent = findPluginByIdOrAlias(allPlugins, parentId);
  const parentEffective = parent
    ? resolvePluginEffectiveEnabled(parent, allPlugins, scope)
    : true;
  if (scope === 'space' && typeof plugin.effective_enabled === 'boolean') {
    return plugin.effective_enabled && parentEffective;
  }
  return parentEffective && selfEnabled;
}

export function resolvePluginDisplayMeta(plugin: PluginSummary): {
  readonly name: string;
  readonly description: string;
} {
  if (plugin.id === 'core.agent' || plugin.id === 'core.chat') {
    return {
      name: plugin.id === 'core.agent' ? plugin.name || '统一 AI 中枢' : '统一 AI 中枢',
      description:
        plugin.id === 'core.agent' && plugin.description
          ? plugin.description
          : '置顶总管、普通对话、统一审批与后台同构子会话的唯一 AI 工作台。',
    };
  }
  if (plugin.id === 'core.bots' || plugin.id === 'core.agent.bots') {
    return {
      name: '专职岗位（Bots）',
      description:
        plugin.description || '在 AI 中枢内按需启用专职角色预设、权限天花板与本机目录绑定。',
    };
  }
  if (plugin.id === 'core.workflows' || plugin.id === 'core.agent.workflows') {
    return {
      name: '自动化与工作流',
      description:
        plugin.description || '定时任务、事件触发器与确定性工作流编排，在 AI 中枢内统一闭环。',
    };
  }
  if (plugin.id === 'core.agent.harness') {
    return {
      name: plugin.name || '本机算力节点（Harness）',
      description:
        plugin.description || '挂载本机 Claude Code / Codex / ACP 与隔离 Worktree 执行器。',
    };
  }
  return { name: plugin.name, description: plugin.description };
}

export interface PluginHierarchyChild {
  readonly plugin: PluginSummary;
  readonly displayName: string;
  readonly displayDescription: string;
  readonly selfEnabled: boolean;
  readonly effectiveEnabled: boolean;
  readonly inheritedOff: boolean;
}

export interface PluginHierarchyGroup {
  readonly parent: PluginSummary;
  readonly displayName: string;
  readonly displayDescription: string;
  readonly selfEnabled: boolean;
  readonly effectiveEnabled: boolean;
  readonly children: readonly PluginHierarchyChild[];
}

export function groupCorePluginsTwoLayer(
  plugins: readonly PluginSummary[],
  scope: PluginToggleScope = 'space',
): readonly PluginHierarchyGroup[] {
  const retained = plugins.filter((item) => isKnownCorePluginId(item.id));
  const parents: PluginSummary[] = [];
  const children: PluginSummary[] = [];

  for (const plugin of retained) {
    const parentId = resolvePluginParentId(plugin);
    if (!parentId) {
      parents.push(plugin);
    } else {
      children.push(plugin);
    }
  }

  parents.sort((a, b) => {
    const aRank = PARENT_SORT_ORDER[a.id] ?? 99;
    const bRank = PARENT_SORT_ORDER[b.id] ?? 99;
    if (aRank !== bRank) return aRank - bRank;
    return compareCorePluginOrder(a.id, b.id);
  });

  const groups: PluginHierarchyGroup[] = [];
  const assignedChildIds = new Set<string>();

  for (const parent of parents) {
    const parentMeta = resolvePluginDisplayMeta(parent);
    const parentSelf = resolvePluginSelfEnabled(parent, scope);
    const parentEffective = resolvePluginEffectiveEnabled(parent, retained, scope);

    const matchedChildren = children
      .filter((child) => {
        const pid = resolvePluginParentId(child);
        return pid ? pluginIdsMatch(pid, parent.id) : false;
      })
      .sort((a, b) => {
        const aRank = CHILD_SORT_ORDER[a.id] ?? 99;
        const bRank = CHILD_SORT_ORDER[b.id] ?? 99;
        if (aRank !== bRank) return aRank - bRank;
        return compareCorePluginOrder(a.id, b.id);
      });

    const childNodes: PluginHierarchyChild[] = matchedChildren.map((child) => {
      assignedChildIds.add(child.id);
      const childMeta = resolvePluginDisplayMeta(child);
      const selfEnabled = resolvePluginSelfEnabled(child, scope);
      const effectiveEnabled = resolvePluginEffectiveEnabled(child, retained, scope);
      return {
        plugin: child,
        displayName: childMeta.name,
        displayDescription: childMeta.description,
        selfEnabled,
        effectiveEnabled,
        inheritedOff: !parentEffective,
      };
    });

    groups.push({
      parent,
      displayName: parentMeta.name,
      displayDescription: parentMeta.description,
      selfEnabled: parentSelf,
      effectiveEnabled: parentEffective,
      children: childNodes,
    });
  }

  // Orphans (if parent plugin is absent from payload) render safely at top level (depth <= 2)
  for (const child of children) {
    if (assignedChildIds.has(child.id)) continue;
    const meta = resolvePluginDisplayMeta(child);
    const selfEnabled = resolvePluginSelfEnabled(child, scope);
    const effectiveEnabled = resolvePluginEffectiveEnabled(child, retained, scope);
    groups.push({
      parent: child,
      displayName: meta.name,
      displayDescription: meta.description,
      selfEnabled,
      effectiveEnabled,
      children: [],
    });
  }

  return groups;
}

export function applyOptimisticPluginToggle(
  plugins: readonly PluginSummary[],
  pluginId: string,
  enabled: boolean | null,
  scope: PluginToggleScope,
): PluginSummary[] {
  const updatedSelf = plugins.map((item) => {
    if (!pluginIdsMatch(item.id, pluginId)) return item;
    if (scope === 'org' && typeof enabled === 'boolean') {
      const nextSelf = enabled && (item.space_override ?? true);
      return {
        ...item,
        org_enabled: enabled,
        self_enabled: nextSelf,
        enabled: nextSelf,
        effective_enabled: nextSelf,
      };
    }
    const nextSelf = item.org_enabled && (enabled ?? true);
    return {
      ...item,
      space_override: enabled,
      self_enabled: nextSelf,
      enabled: nextSelf,
      effective_enabled: nextSelf,
    };
  });
  return updatedSelf.map((item) => {
    const parentId = resolvePluginParentId(item);
    if (!parentId) return item;
    const parent = findPluginByIdOrAlias(updatedSelf, parentId);
    const parentEff = parent ? resolvePluginSelfEnabled(parent, 'space') : true;
    const selfVal = resolvePluginSelfEnabled(item, 'space');
    const eff = parentEff && selfVal;
    return {
      ...item,
      self_enabled: selfVal,
      effective_enabled: eff,
      enabled: eff,
    };
  });
}

export function buildEffectiveEnabledPluginMap(
  plugins: readonly PluginSummary[],
  defaults: Readonly<Record<string, boolean>>,
): Record<string, boolean> {
  const map: Record<string, boolean> = {
    ...defaults,
    'core.agent': true,
    'core.agent.bots': true,
    'core.agent.workflows': true,
    'core.agent.harness': true,
  };
  for (const plugin of plugins) {
    if (plugin.id.startsWith('core.') && !isKnownCorePluginId(plugin.id)) {
      continue;
    }
    const effective = resolvePluginEffectiveEnabled(plugin, plugins, 'space');
    for (const alias of getPluginIdAliases(plugin.id)) {
      map[alias] = effective;
    }
  }
  return map;
}
