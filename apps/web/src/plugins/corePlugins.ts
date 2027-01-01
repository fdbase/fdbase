export const CORE_PLUGIN_IDS = [
  'core.chat',
  'core.bots',
  'core.workspace',
  'core.tables',
  'core.meetings',
  'core.workflows',
  'core.calendar',
] as const;

export type CorePluginId = (typeof CORE_PLUGIN_IDS)[number];

export interface CorePluginMeta {
  readonly id: CorePluginId;
  readonly name: string;
  readonly description: string;
}

export const CORE_PLUGIN_CATALOG: readonly CorePluginMeta[] = [
  {
    id: 'core.chat',
    name: '对话工作台',
    description: 'AI 对话、工具调用与人工审批工作台。',
  },
  {
    id: 'core.bots',
    name: '多 Bot 协作',
    description: '空间级多 Bot 角色编排、权限矩阵与值班触发器。',
  },
  {
    id: 'core.workspace',
    name: '知识工作区',
    description: '含目录树、Markdown 文档与基础文件管理。',
  },
  {
    id: 'core.tables',
    name: '多维表格',
    description: '结构化数据表、字段视图与记录管理。',
  },
  {
    id: 'core.meetings',
    name: '会议录音与纪要',
    description: '会议录音转写、摘要提炼与行动项追踪。',
  },
  {
    id: 'core.workflows',
    name: '工作流引擎',
    description: 'DAG 自动化流程编排、检查点与人工审批续跑。',
  },
  {
    id: 'core.calendar',
    name: '日程日历',
    description: '空间日程排期、ICS 导入与冲突检测。',
  },
] as const;

export const CORE_PLUGIN_ID_SET: ReadonlySet<string> = new Set(CORE_PLUGIN_IDS);

const CORE_PLUGIN_ORDER_INDEX = new Map<string, number>(
  CORE_PLUGIN_IDS.map((id, idx) => [id, idx]),
);

export const CORE_PLUGIN_META_BY_ID: Readonly<
  Record<CorePluginId, CorePluginMeta>
> = {
  'core.chat': CORE_PLUGIN_CATALOG[0],
  'core.bots': CORE_PLUGIN_CATALOG[1],
  'core.workspace': CORE_PLUGIN_CATALOG[2],
  'core.tables': CORE_PLUGIN_CATALOG[3],
  'core.meetings': CORE_PLUGIN_CATALOG[4],
  'core.workflows': CORE_PLUGIN_CATALOG[5],
  'core.calendar': CORE_PLUGIN_CATALOG[6],
};

export function isRetainedCorePluginId(
  pluginId: string,
): pluginId is CorePluginId {
  return CORE_PLUGIN_ID_SET.has(pluginId);
}

export function createDefaultEnabledCorePlugins(): Record<
  CorePluginId,
  boolean
> {
  return {
    'core.chat': true,
    'core.bots': true,
    'core.workspace': true,
    'core.tables': true,
    'core.meetings': true,
    'core.workflows': true,
    'core.calendar': true,
  };
}

export function compareCorePluginOrder(aId: string, bId: string): number {
  const aIdx = CORE_PLUGIN_ORDER_INDEX.get(aId) ?? Number.MAX_SAFE_INTEGER;
  const bIdx = CORE_PLUGIN_ORDER_INDEX.get(bId) ?? Number.MAX_SAFE_INTEGER;
  return aIdx - bIdx;
}
