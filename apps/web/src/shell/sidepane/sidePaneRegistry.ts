import type { PluginSummary } from '../../api/types';
import {
  findPluginByIdOrAlias,
  resolvePluginEffectiveEnabled,
} from '../../plugins/pluginHierarchy';
import type { SidePaneTabKind, SidePaneTabScope } from './sidePaneTypes';

export interface SidePaneAvailabilityContext {
  readonly plugins: readonly PluginSummary[];
  readonly isPluginEnabled?: (pluginId: string) => boolean;
  readonly isLocalRuntime: boolean;
}

export interface SidePaneTabRegistration {
  readonly kind: SidePaneTabKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly ownerPluginId: string | null;
  readonly parentPluginId: string | null;
  readonly requiresLocalRuntime: boolean;
  readonly defaultScope: SidePaneTabScope;
  readonly overflowEligible: boolean;
}

export interface RegisteredPluginSidePaneTab {
  readonly extensionId: string;
  readonly title: string;
  readonly description?: string;
  readonly slot: 'side_pane' | 'detail_inspector' | 'inspector';
  readonly parentPluginId?: string | null;
}

export const SIDE_PANE_TAB_REGISTRY: Readonly<
  Record<SidePaneTabKind, SidePaneTabRegistration>
> = {
  new_tab: {
    kind: 'new_tab',
    label: '新标签页',
    shortLabel: '新标签页',
    description: '快速检索并打开工作区对象或侧栏能力',
    ownerPluginId: null,
    parentPluginId: null,
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: false,
  },
  workspace_doc: {
    kind: 'workspace_doc',
    label: '文档与文件',
    shortLabel: '文档',
    description: '对照预览 Space Markdown 文档与文件',
    ownerPluginId: 'core.workspace',
    parentPluginId: null,
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: false,
  },
  workspace_table: {
    kind: 'workspace_table',
    label: '多维表格',
    shortLabel: '表格',
    description: '侧栏对照筛选多维表格与记录',
    ownerPluginId: 'core.tables',
    parentPluginId: 'core.workspace',
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: true,
  },
  meeting: {
    kind: 'meeting',
    label: '会议纪要',
    shortLabel: '会议',
    description: '查看会议摘要、转写与待办行动项',
    ownerPluginId: 'core.meetings',
    parentPluginId: 'core.workspace',
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: true,
  },
  calendar_event: {
    kind: 'calendar_event',
    label: '日程详情',
    shortLabel: '日程',
    description: '查看日程安排、参会人与关联文档',
    ownerPluginId: 'core.calendar',
    parentPluginId: 'core.workspace',
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: true,
  },
  agent_chat: {
    kind: 'agent_chat',
    label: '对话',
    shortLabel: '对话',
    description: '在当前视图旁发起支线提问或查看子对话',
    ownerPluginId: 'core.agent',
    parentPluginId: null,
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: false,
  },
  agent_inspect: {
    kind: 'agent_inspect',
    label: '运行态与诊断',
    shortLabel: '诊断',
    description: '查看当前会话生效模型、引擎与上下文诊断',
    ownerPluginId: 'core.agent',
    parentPluginId: null,
    requiresLocalRuntime: false,
    defaultScope: 'session',
    overflowEligible: true,
  },
  workflow_run: {
    kind: 'workflow_run',
    label: '工作流运行',
    shortLabel: '工作流',
    description: '查看自动化工作流单次运行的步骤与产物',
    ownerPluginId: 'core.agent.workflows',
    parentPluginId: 'core.agent',
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: true,
  },
  local_file: {
    kind: 'local_file',
    label: '本地源码',
    shortLabel: '源码',
    description: '浏览本机目录文件与源码高亮阅读',
    ownerPluginId: 'core.agent.harness',
    parentPluginId: 'core.agent',
    requiresLocalRuntime: true,
    defaultScope: 'workspace',
    overflowEligible: false,
  },
  git_diff: {
    kind: 'git_diff',
    label: '变更',
    shortLabel: '变更',
    description: '审查本轮代码改动、未暂存与已暂存变更',
    ownerPluginId: 'core.agent.harness',
    parentPluginId: 'core.agent',
    requiresLocalRuntime: true,
    defaultScope: 'session',
    overflowEligible: false,
  },
  terminal: {
    kind: 'terminal',
    label: '终端',
    shortLabel: '终端',
    description: '连接本机零 IPC PTY 终端与命令输出流',
    ownerPluginId: 'core.agent.harness',
    parentPluginId: 'core.agent',
    requiresLocalRuntime: true,
    defaultScope: 'workspace',
    overflowEligible: false,
  },
  worktrees: {
    kind: 'worktrees',
    label: '工作树',
    shortLabel: '工作树',
    description: '查看隔离 Git Worktree 列表与状态',
    ownerPluginId: 'core.agent.harness',
    parentPluginId: 'core.agent',
    requiresLocalRuntime: true,
    defaultScope: 'workspace',
    overflowEligible: true,
  },
  plugin_view: {
    kind: 'plugin_view',
    label: '扩展视图',
    shortLabel: '扩展',
    description: '承载声明 side_pane / detail_inspector 槽位的已安装扩展',
    ownerPluginId: null,
    parentPluginId: null,
    requiresLocalRuntime: false,
    defaultScope: 'workspace',
    overflowEligible: false,
  },
};

const registeredPluginTabs = new Map<string, RegisteredPluginSidePaneTab>();

export function registerSidePanePluginTab(
  entry: RegisteredPluginSidePaneTab,
): () => void {
  registeredPluginTabs.set(entry.extensionId, entry);
  return () => {
    registeredPluginTabs.delete(entry.extensionId);
  };
}

export function getRegisteredSidePanePluginTabs(): readonly RegisteredPluginSidePaneTab[] {
  return Array.from(registeredPluginTabs.values());
}

/**
 * Resolves ADR-0008 `effective_enabled = parent.enabled && child.enabled`.
 */
export function isPluginEffectivelyEnabled(
  pluginId: string | null,
  parentPluginId: string | null,
  ctx: SidePaneAvailabilityContext,
): boolean {
  if (!pluginId) return true;

  if (ctx.plugins.length > 0) {
    if (parentPluginId) {
      const parent = findPluginByIdOrAlias(ctx.plugins, parentPluginId);
      if (parent && !resolvePluginEffectiveEnabled(parent, ctx.plugins, 'space')) {
        return false;
      }
    }
    const target = findPluginByIdOrAlias(ctx.plugins, pluginId);
    if (target) {
      return resolvePluginEffectiveEnabled(target, ctx.plugins, 'space');
    }
    if (
      parentPluginId &&
      ctx.isPluginEnabled &&
      !ctx.isPluginEnabled(parentPluginId)
    ) {
      return false;
    }
  }

  if (ctx.isPluginEnabled) {
    if (parentPluginId && !ctx.isPluginEnabled(parentPluginId)) {
      return false;
    }
    return ctx.isPluginEnabled(pluginId);
  }
  return true;
}

export function isSidePaneKindAvailable(
  kind: SidePaneTabKind,
  ctx: SidePaneAvailabilityContext,
): boolean {
  const reg = SIDE_PANE_TAB_REGISTRY[kind];
  if (!reg) return false;
  if (reg.requiresLocalRuntime && !ctx.isLocalRuntime) {
    return false;
  }
  return isPluginEffectivelyEnabled(reg.ownerPluginId, reg.parentPluginId, ctx);
}
