import { getWorkspaceCreateOptions } from './workspace';
import type { SpaceId } from './types';
import type {
  WorkspaceCreateNodeOption,
  WorkspaceCreateOptionsResponse,
  WorkspacePageTemplate,
} from './workspaceTypes';

export const DEFAULT_BLANK_PAGE_TITLE = '未命名文档';
export const DEFAULT_BLANK_TABLE_NAME = '未命名数据表';

const DEFAULT_UNTITLED_TITLES = new Set([
  '', '未命名文档', '未命名页面', '未命名', 'untitled', 'untitled page', 'untitled document',
]);

export function isDefaultUntitledPageTitle(title: string): boolean {
  return DEFAULT_UNTITLED_TITLES.has(title.trim().toLowerCase());
}

export const DEFAULT_WORKSPACE_PAGE_TEMPLATES: readonly WorkspacePageTemplate[] = [
  {
    id: 'meeting-notes', icon: 'calendar', title_zh: '会议纪要', title_en: 'Meeting Notes',
    description_zh: '议程、核心结论与跟进待办', description_en: 'Agenda, key decisions, and action items',
    suggested_title_zh: '会议纪要', suggested_title_en: 'Meeting Notes',
    content_markdown: '## 会议信息\n\n- 时间：\n- 参会人：\n\n## 讨论议程\n\n1. \n\n## 核心结论\n\n> [!NOTE]\n> 在此记录本次会议达成的关键决策。\n\n## 跟进待办\n\n- [ ] 明确负责人与截止时间',
  },
  {
    id: 'project-spec', icon: 'file-text', title_zh: '方案规格', title_en: 'Project Spec',
    description_zh: '背景目标、范围、里程碑与风险', description_en: 'Goals, scope, milestones, and risks',
    suggested_title_zh: '方案规格', suggested_title_en: 'Project Spec',
    content_markdown: '## 背景与目标\n\n简述本次项目的核心问题、目标用户与衡量指标。\n\n## 范围与方案\n\n- 核心能力：\n- 非目标边界：\n\n## 里程碑\n\n| 阶段 | 目标 | 负责人 | 截止日期 |\n| --- | --- | --- | --- |\n| M1 | 方案评审 | | |\n| M2 | 开发联调 | | |\n\n## 风险与应对\n\n- ',
  },
  {
    id: 'weekly-review', icon: 'target', title_zh: '周报复盘', title_en: 'Weekly Review',
    description_zh: '本周进展、复盘与下周计划', description_en: 'Highlights, reflection, and next week',
    suggested_title_zh: '周报复盘', suggested_title_en: 'Weekly Review',
    content_markdown: '## 本周进展\n\n- \n\n## 关键指标与复盘\n\n- 做得好的地方：\n- 需要改进的地方：\n\n## 阻塞与待协调\n\n- \n\n## 下周计划\n\n- [ ] ',
  },
  {
    id: 'decision-log', icon: 'scale', title_zh: '决策记录', title_en: 'Decision Log',
    description_zh: '背景、备选方案、结论与影响', description_en: 'Context, options, decision, and impact',
    suggested_title_zh: '决策记录', suggested_title_en: 'Decision Log',
    content_markdown: '## 决策背景\n\n说明本次需要拍板的问题与约束条件。\n\n## 备选方案\n\n1. 方案 A：\n2. 方案 B：\n\n## 最终结论\n\n> [!NOTE]\n> 写明选定方案、核心理由与负责人。\n\n## 影响与后续\n\n- [ ] 同步相关团队并跟踪落地',
  },
];

export interface FallbackCreateOptionsParams {
  tablesEnabled: boolean;
  extensionOptions?: readonly WorkspaceCreateNodeOption[];
}

export function buildFallbackWorkspaceCreateOptions({
  tablesEnabled,
  extensionOptions = [],
}: FallbackCreateOptionsParams): WorkspaceCreateOptionsResponse {
  const nodeTypes: WorkspaceCreateNodeOption[] = [
    {
      provider_plugin: 'core.workspace', node_kind: 'page', group: 'core', create_mode: 'instant_page',
      title_zh: '空白文档', title_en: 'Blank Page',
      description_zh: '立即创建空白块级文档并开始输入', description_en: 'Create a blank block document right away',
      icon: 'file-text', supports_children: true,
    },
  ];
  if (tablesEnabled) {
    nodeTypes.push({
      provider_plugin: 'core.tables', node_kind: 'table', group: 'core', create_mode: 'instant_table',
      title_zh: '多维表格', title_en: 'Database Table',
      description_zh: '网格、看板、画廊与日历多视图数据表', description_en: 'Grid, kanban, gallery, and calendar views',
      icon: 'table-2', supports_children: true,
    });
  }
  nodeTypes.push({
    provider_plugin: 'core.workspace', node_kind: 'file', group: 'core', create_mode: 'upload_file',
    title_zh: '上传文件', title_en: 'Upload File',
    description_zh: '导入 PDF、图片或资料并挂入知识树', description_en: 'Import PDFs, images, or docs into the tree',
    icon: 'upload', supports_children: false,
  });
  if (extensionOptions.length > 0) nodeTypes.push(...extensionOptions);
  return { node_types: nodeTypes, page_templates: [...DEFAULT_WORKSPACE_PAGE_TEMPLATES] };
}

export async function fetchWorkspaceCreateOptionsWithFallback(
  spaceId: SpaceId,
  opts: { tablesEnabled: boolean; signal?: AbortSignal },
): Promise<WorkspaceCreateOptionsResponse> {
  if (!spaceId) return buildFallbackWorkspaceCreateOptions({ tablesEnabled: opts.tablesEnabled });
  try {
    const res = await getWorkspaceCreateOptions(spaceId, opts.signal);
    const nodeTypes = Array.isArray(res?.node_types)
      ? res.node_types.filter((opt) => !(opt.create_mode === 'instant_table' && !opts.tablesEnabled))
      : buildFallbackWorkspaceCreateOptions({ tablesEnabled: opts.tablesEnabled }).node_types;
    const pageTemplates =
      Array.isArray(res?.page_templates) && res.page_templates.length > 0
        ? res.page_templates
        : [...DEFAULT_WORKSPACE_PAGE_TEMPLATES];
    return { node_types: nodeTypes, page_templates: pageTemplates };
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return buildFallbackWorkspaceCreateOptions({ tablesEnabled: opts.tablesEnabled });
  }
}
