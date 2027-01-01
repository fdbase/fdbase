import type { UnifiedExtensionEntry } from '../../plugins/types';
import {
  getRegisteredSidePanePluginTabs,
  isPluginEffectivelyEnabled,
  isSidePaneKindAvailable,
  type SidePaneAvailabilityContext,
} from './sidePaneRegistry';
import type { SidePaneTabDescriptor, SidePaneTabKind } from './sidePaneTypes';

export interface SidePaneLauncherCardSpec {
  readonly id: 'chat' | 'files' | 'diff' | 'terminal';
  readonly label: string;
  readonly hint: string;
  readonly kind: SidePaneTabKind;
}

export interface SidePaneOverflowItem {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly kind: SidePaneTabKind;
  readonly descriptor: SidePaneTabDescriptor;
  readonly isExtension?: boolean;
}

/**
 * Spec §3: Single row "打开" with up to 4 cards (对话 / 文件 / 变更 / 终端),
 * gated by ADR-0008 `effective_enabled` cascade and local runtime availability.
 */
export function getPrimaryLauncherCards(
  ctx: SidePaneAvailabilityContext,
): readonly SidePaneLauncherCardSpec[] {
  const cards: SidePaneLauncherCardSpec[] = [];

  if (isSidePaneKindAvailable('agent_chat', ctx)) {
    cards.push({
      id: 'chat',
      label: '对话',
      hint: '发起侧栏支线对话',
      kind: 'agent_chat',
    });
  }

  const workspaceAvailable = isSidePaneKindAvailable('workspace_doc', ctx);
  const localFileAvailable = isSidePaneKindAvailable('local_file', ctx);
  if (workspaceAvailable || localFileAvailable) {
    cards.push({
      id: 'files',
      label: '文件',
      hint: localFileAvailable ? '打开空间文档或本地源码' : '打开空间文档与表格',
      kind: workspaceAvailable ? 'workspace_doc' : 'local_file',
    });
  }

  if (isSidePaneKindAvailable('git_diff', ctx)) {
    cards.push({
      id: 'diff',
      label: '变更',
      hint: '审查代码改动与差异',
      kind: 'git_diff',
    });
  }

  if (isSidePaneKindAvailable('terminal', ctx)) {
    cards.push({
      id: 'terminal',
      label: '终端',
      hint: '打开本机终端会话',
      kind: 'terminal',
    });
  }

  return cards.slice(0, 4);
}

/**
 * Spec §3: Top-right `...` overflow menu collects remaining enabled core
 * capabilities and installed extensions (zero uninstalled store ads).
 */
export function getOverflowLauncherItems(
  ctx: SidePaneAvailabilityContext,
  installedExtensions: readonly UnifiedExtensionEntry[] = [],
): readonly SidePaneOverflowItem[] {
  const items: SidePaneOverflowItem[] = [];

  const coreOverflows: ReadonlyArray<{
    kind: SidePaneTabKind;
    id: string;
    label: string;
    description: string;
    uri: string;
  }> = [
    {
      kind: 'workspace_table',
      id: 'overflow:workspace_table',
      label: '多维表格',
      description: '在副屏对照筛选表格记录',
      uri: 'sidepane://tables/browse',
    },
    {
      kind: 'meeting',
      id: 'overflow:meeting',
      label: '会议纪要',
      description: '对照最近会议转写与行动项',
      uri: 'sidepane://meetings/browse',
    },
    {
      kind: 'calendar_event',
      id: 'overflow:calendar_event',
      label: '日程详情',
      description: '查看近期日程与参会信息',
      uri: 'sidepane://calendar/browse',
    },
    {
      kind: 'workflow_run',
      id: 'overflow:workflow_run',
      label: '工作流运行',
      description: '查看最近自动化运行记录与日志',
      uri: 'sidepane://workflows/runs',
    },
    {
      kind: 'agent_inspect',
      id: 'overflow:agent_inspect',
      label: '运行态与诊断',
      description: '查看生效模型、引擎与上下文诊断',
      uri: 'sidepane://agent/inspect',
    },
    {
      kind: 'worktrees',
      id: 'overflow:worktrees',
      label: '工作树',
      description: '查看本机隔离 Git Worktree 状态',
      uri: 'sidepane://harness/worktrees',
    },
  ];

  for (const spec of coreOverflows) {
    if (!isSidePaneKindAvailable(spec.kind, ctx)) continue;
    items.push({
      id: spec.id,
      label: spec.label,
      description: spec.description,
      kind: spec.kind,
      descriptor: {
        kind: spec.kind,
        title: spec.label,
        uri: spec.uri,
        replaceActiveNewTab: true,
      },
    });
  }

  const seenExt = new Set<string>();
  for (const ext of installedExtensions) {
    if (!ext.enabled) continue;
    const rawSlots = ext.ui_slots as readonly string[];
    const hasSidePaneSlot = rawSlots.some(
      (s) => s === 'inspector' || s === 'side_pane' || s === 'detail_inspector',
    );
    if (!hasSidePaneSlot || seenExt.has(ext.id)) continue;
    seenExt.add(ext.id);
    items.push({
      id: `ext:${ext.id}`,
      label: ext.name,
      description: ext.description || '已安装扩展侧栏视图',
      kind: 'plugin_view',
      isExtension: true,
      descriptor: {
        kind: 'plugin_view',
        title: ext.name,
        uri: `ext://${ext.id}/side_pane`,
        pluginId: ext.id,
        replaceActiveNewTab: true,
        payload: {
          extensionId: ext.id,
          extensionName: ext.name,
          extensionDescription: ext.description,
          extensionSlot: 'detail_inspector',
        },
      },
    });
  }

  for (const reg of getRegisteredSidePanePluginTabs()) {
    if (seenExt.has(reg.extensionId)) continue;
    if (
      reg.parentPluginId &&
      !isPluginEffectivelyEnabled(reg.parentPluginId, null, ctx)
    ) {
      continue;
    }
    seenExt.add(reg.extensionId);
    items.push({
      id: `reg:${reg.extensionId}`,
      label: reg.title,
      description: reg.description || '扩展侧栏视图',
      kind: 'plugin_view',
      isExtension: true,
      descriptor: {
        kind: 'plugin_view',
        title: reg.title,
        uri: `ext://${reg.extensionId}/${reg.slot}`,
        pluginId: reg.extensionId,
        replaceActiveNewTab: true,
        payload: {
          extensionId: reg.extensionId,
          extensionName: reg.title,
          extensionDescription: reg.description,
          extensionSlot: reg.slot,
        },
      },
    });
  }

  return items;
}
